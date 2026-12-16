"""
Cinegen Studio — Permanent Serverless Video Diffusion API on Modal.

Deploy once:
    modal deploy modal/cinegen_video_api.py

Supports both Text-to-Video (T2V) and Image-to-Video (I2V) scene chaining via
Lightricks/LTX-Video in bfloat16 on an NVIDIA L4 GPU, with persistent Hugging Face
weight caching in a Modal Volume (/models) and 60-second idle scale-down.
"""

from __future__ import annotations

import base64
import io
import os
import tempfile
from typing import Any, Optional

import modal

APP_NAME = "cinegen-video-api"
VOLUME_NAME = "cinegen-hf-cache"
MODEL_DIR = "/models"
DEFAULT_MODEL_ID = os.environ.get("CINEGEN_MODAL_MODEL_ID", "Lightricks/LTX-Video")
GPU_TYPE = os.environ.get("CINEGEN_MODAL_GPU", "L4")

app = modal.App(APP_NAME)

vol = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install(
        "torch",
        "diffusers",
        "transformers",
        "accelerate",
        "sentencepiece",
        "imageio[ffmpeg]",
        "huggingface-hub",
        "fastapi[standard]",
        "pillow",
        "numpy",
    )
    .env(
        {
            "HF_HOME": MODEL_DIR,
            "HF_HUB_CACHE": f"{MODEL_DIR}/hub",
            "TORCH_HOME": f"{MODEL_DIR}/torch",
            "HF_HUB_ENABLE_HF_TRANSFER": "0",
        }
    )
)

with image.imports():
    import imageio.v2 as imageio
    import numpy as np
    import torch
    from diffusers import LTXImageToVideoPipeline, LTXPipeline
    from fastapi import HTTPException, Response
    from PIL import Image
    from pydantic import BaseModel, Field, ValidationError

    class GenerateVideoRequest(BaseModel):
        prompt: str = Field(..., min_length=1, max_length=2000)
        negative_prompt: str = Field(
            default="worst quality, inconsistent motion, blurry, jittery, distorted, watermark, low resolution"
        )
        width: int = Field(default=704, ge=256, le=1280)
        height: int = Field(default=480, ge=256, le=1280)
        num_frames: int = Field(default=121, ge=9, le=257)
        num_inference_steps: int = Field(default=8, ge=4, le=50)
        guidance_scale: float = Field(default=3.0, ge=1.0, le=12.0)
        fps: int = Field(default=24, ge=8, le=30)
        seed: Optional[int] = Field(default=None)
        image_base64: Optional[str] = Field(default=None)


def _snap_dim_32(value: int, minimum: int = 256, maximum: int = 1280) -> int:
    clamped = max(minimum, min(maximum, int(value)))
    snapped = (clamped // 32) * 32
    return max(minimum, snapped)


def _snap_ltx_frames(num_frames: int) -> int:
    """LTX-Video requires num_frames = 8 * k + 1 (e.g., 25, 49, 97, 121, 161)."""
    clamped = max(9, min(257, int(num_frames)))
    return ((clamped - 1) // 8) * 8 + 1


def _decode_base64_image(raw: str, width: int, height: int):
    data = raw.strip()
    if "," in data and data.lower().startswith("data:"):
        data = data.split(",", 1)[1]
    img_bytes = base64.b64decode(data)
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    if img.size != (width, height):
        img = img.resize((width, height), Image.Resampling.LANCZOS)
    return img


def _frames_to_mp4_bytes(frames: list[Any], fps: int = 24) -> bytes:
    with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tmp:
        tmp_path = tmp.name

    try:
        with imageio.get_writer(
            tmp_path,
            fps=fps,
            codec="libx264",
            pixelformat="yuv420p",
            macro_block_size=1,
            ffmpeg_params=["-movflags", "+faststart", "-crf", "20"],
        ) as writer:
            for frame in frames:
                arr = np.asarray(frame)
                if arr.dtype != np.uint8:
                    arr = np.clip(arr * 255.0, 0, 255).astype(np.uint8)
                writer.append_data(arr)

        with open(tmp_path, "rb") as f:
            return f.read()
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


@app.cls(
    image=image,
    gpu=GPU_TYPE,
    volumes={MODEL_DIR: vol},
    scaledown_window=60,
    timeout=300,
    startup_timeout=600,
)
class CinegenVideoEngine:
    @modal.enter()
    def load_models(self) -> None:
        os.environ["HF_HOME"] = MODEL_DIR
        os.environ["HF_HUB_CACHE"] = f"{MODEL_DIR}/hub"

        total_vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024**3)
        use_offload = total_vram_gb < 20.0
        print(
            f"[cinegen-video-api] Loading {DEFAULT_MODEL_ID} in bfloat16 "
            f"(HF_HOME={MODEL_DIR}, GPU={torch.cuda.get_device_name(0)}, "
            f"VRAM={total_vram_gb:.1f}GB, cpu_offload={use_offload})..."
        )
        self.model_id = DEFAULT_MODEL_ID

        self.t2v_pipe = LTXPipeline.from_pretrained(
            self.model_id,
            torch_dtype=torch.bfloat16,
            cache_dir=f"{MODEL_DIR}/hub",
        )
        if use_offload:
            self.t2v_pipe.enable_model_cpu_offload()
        else:
            self.t2v_pipe.to("cuda")
        if hasattr(self.t2v_pipe, "vae") and hasattr(self.t2v_pipe.vae, "enable_tiling"):
            self.t2v_pipe.vae.enable_tiling()

        # Share weights directly with the I2V pipeline (zero duplicate VRAM)
        if hasattr(LTXImageToVideoPipeline, "from_pipe"):
            self.i2v_pipe = LTXImageToVideoPipeline.from_pipe(self.t2v_pipe)
        else:
            self.i2v_pipe = LTXImageToVideoPipeline(**self.t2v_pipe.components)
        if use_offload:
            self.i2v_pipe.enable_model_cpu_offload()

        # Persist downloaded weights immediately to the attached Modal Volume
        try:
            vol.commit()
        except Exception as err:
            print(f"[cinegen-video-api] Volume commit note: {err}")

        print(f"[cinegen-video-api] Ready on CUDA ({torch.cuda.get_device_name(0)})")

    @modal.fastapi_endpoint(method="POST")
    def generate(self, payload: dict[str, Any]):
        try:
            req = GenerateVideoRequest.model_validate(payload)
        except ValidationError as err:
            raise HTTPException(status_code=422, detail=err.errors())

        width = _snap_dim_32(req.width)
        height = _snap_dim_32(req.height)
        num_frames = _snap_ltx_frames(req.num_frames)
        fps = max(8, min(30, int(req.fps)))

        generator = None
        if req.seed is not None:
            generator = torch.Generator(device="cuda").manual_seed(abs(int(req.seed)))

        mode = "i2v" if (req.image_base64 and req.image_base64.strip()) else "t2v"
        print(
            f"[cinegen-video-api] Rendering {mode.upper()} {width}x{height} "
            f"frames={num_frames} steps={req.num_inference_steps} fps={fps}"
        )

        with torch.inference_mode():
            if mode == "i2v":
                try:
                    init_image = _decode_base64_image(req.image_base64 or "", width, height)
                except Exception as err:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Invalid image_base64 payload: {err}",
                    )
                result = self.i2v_pipe(
                    image=init_image,
                    prompt=req.prompt,
                    negative_prompt=req.negative_prompt,
                    width=width,
                    height=height,
                    num_frames=num_frames,
                    num_inference_steps=req.num_inference_steps,
                    guidance_scale=req.guidance_scale,
                    generator=generator,
                )
            else:
                result = self.t2v_pipe(
                    prompt=req.prompt,
                    negative_prompt=req.negative_prompt,
                    width=width,
                    height=height,
                    num_frames=num_frames,
                    num_inference_steps=req.num_inference_steps,
                    guidance_scale=req.guidance_scale,
                    generator=generator,
                )

        frames = result.frames[0]
        mp4_bytes = _frames_to_mp4_bytes(frames, fps=fps)
        print(f"[cinegen-video-api] Done ({mode.upper()}): {len(frames)} frames, {len(mp4_bytes)} bytes")

        return Response(
            content=mp4_bytes,
            media_type="video/mp4",
            headers={
                "X-Cinegen-Backend": "modal-ltx-video",
                "X-Cinegen-Model": self.model_id,
                "X-Cinegen-Mode": mode,
                "X-Cinegen-Frames": str(len(frames)),
            },
        )
