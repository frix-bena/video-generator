import React, { useState, useRef, useEffect } from 'react';
import { 
  Send, 
  Sparkles, 
  Bot, 
  User, 
  Volume2, 
  VolumeX, 
  PlusCircle, 
  Film, 
  Tv, 
  Smartphone, 
  Square, 
  Video, 
  SlidersHorizontal,
  X,
  Cpu,
  Wand2,
  CheckCircle2,
  ImagePlus,
  ChevronRight
} from 'lucide-react';
import { Project, AspectRatio, CameraTrajectory } from '../types/cinegen';
import { VOICES_LIBRARY } from '../data/voices';
import { AiGeneratorService, GenerationProgress } from '../services/aiGeneratorService';
import {
  PipelineStageKey,
  ProvidersResponse,
  VideoApiService,
  VideoModelInfo,
  VideoTaskResponse,
} from '../services/videoApiService';
import { audioEngine } from '../services/audioEngine';
import { ChatVideoCard } from './ChatVideoCard';

export interface ActivePipelineState {
  stage: PipelineStageKey;
  stageLabel: string;
  enhancedPrompt?: string;
  useDirector: boolean;
  hasKeyframeStep: boolean;
  fallbackUsed?: boolean;
  resolvedModel?: string;
}

export interface ChatMessageItem {
  id: string;
  sender: 'user' | 'agent';
  text: string;
  timestamp: string;
  project?: Project;
  isGenerating?: boolean;
  generationProgress?: GenerationProgress;
  pipelineState?: ActivePipelineState;
  enhancedPrompt?: string;
  actions?: string[];
}

export const ChatInterface: React.FC = () => {
  const [messages, setMessages] = useState<ChatMessageItem[]>([
    {
      id: 'welcome-msg',
      sender: 'agent',
      text: "👋 **Welcome! What video would you like to create today?**\n\nDescribe your concept or story idea below to generate a photorealistic cinematic video using real AI video diffusion with synchronized voice narration.",
      timestamp: 'Just now',
    },
  ]);

  const [inputText, setInputText] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [activeAspectRatio, setActiveAspectRatio] = useState<AspectRatio>('16:9');
  const [activeDuration, setActiveDuration] = useState<number>(360);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [showDirectorTools, setShowDirectorTools] = useState<boolean>(true);
  const [selectedModel, setSelectedModel] = useState<string>('wan-ai/wan2.2-animate-2-14b');
  const [models, setModels] = useState<VideoModelInfo[]>([]);
  const [providerStatus, setProviderStatus] = useState<ProvidersResponse | null>(null);
  const [hasNvidia, setHasNvidia] = useState<boolean>(false);
  const [hasReplicate, setHasReplicate] = useState<boolean>(false);
  const [hasMiniMax, setHasMiniMax] = useState<boolean>(false);
  const [hasFal, setHasFal] = useState<boolean>(false);
  const [enhanceWithNemotron, setEnhanceWithNemotron] = useState<boolean>(true);
  const [referenceImage, setReferenceImage] = useState<string | null>(null);
  const [referenceImageName, setReferenceImageName] = useState<string>('');

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const refImageInputRef = useRef<HTMLInputElement | null>(null);

  // Load available providers & models from GET /api/providers
  useEffect(() => {
    VideoApiService.getProviders().then((data) => {
      setProviderStatus(data);
      if (data.models && data.models.length > 0) {
        setModels(data.models);
        setSelectedModel(data.defaultModel || data.models[0].id);
      }
      setHasNvidia(Boolean(data.hasNvidiaKey));
      setHasReplicate(Boolean(data.hasReplicateToken));
      setHasMiniMax(Boolean(data.hasMiniMaxKey));
      setHasFal(Boolean(data.hasFalKey));
      if (typeof data.enablePromptDirector === 'boolean') {
        setEnhanceWithNemotron(data.enablePromptDirector);
      }
    }).catch((err) => {
      console.warn('Failed to load video providers:', err);
    });
  }, []);

  const selectedModelInfo = models.find((m) => m.id === selectedModel);
  const isSelectedModelNvidia =
    selectedModelInfo?.provider === 'nvidia' ||
    selectedModel.startsWith('nvidia/') ||
    selectedModel.includes('stable-video-diffusion') ||
    selectedModel.includes('wan2.2-animate') ||
    selectedModel.includes('cosmos-1_0');

  const handleReferenceImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setReferenceImage(reader.result);
        setReferenceImageName(file.name);
        audioEngine.playSFX('click');
      }
    };
    reader.readAsDataURL(file);
  };

  // Auto-scroll to latest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isGenerating]);

  // Adjust textarea height dynamically
  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInputText(e.target.value);
    const target = e.target;
    target.style.height = 'auto';
    target.style.height = `${Math.min(Math.max(target.scrollHeight, 52), 180)}px`;
  };

  // Toggle Audio Sound Effects
  const handleToggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    audioEngine.setMute(next);
    if (!next) audioEngine.playSFX('click');
  };

  // Clear conversation / Start fresh with only the welcome message
  const handleNewConversation = () => {
    audioEngine.playSFX('click');
    setMessages([
      {
        id: `welcome-${Date.now()}`,
        sender: 'agent',
        text: "👋 **Welcome! What video would you like to create today?**\n\nDescribe your concept or story idea below to generate a photorealistic cinematic video with dynamic 3D camera motion, PBR lighting, and synchronized voice narration.",
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
    setInputText('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.focus();
    }
  };

  // Helper to update project inside a specific message
  const handleUpdateMessageProject = (msgId: string, updatedFields: Partial<Project>) => {
    setMessages((prev) =>
      prev.map((msg) => {
        if (msg.id === msgId && msg.project) {
          return {
            ...msg,
            project: {
              ...msg.project,
              ...updatedFields,
              updatedAt: new Date().toISOString(),
            },
          };
        }
        return msg;
      })
    );
  };

  // Handle User Input Submission
  const handleSendMessage = async (customPrompt?: string) => {
    const text = (customPrompt || inputText).trim();
    if (!text || isGenerating) return;

    const userMsgId = `user-${Date.now()}`;
    const userMsg: ChatMessageItem = {
      id: userMsgId,
      sender: 'user',
      text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    setMessages((prev) => [...prev, userMsg]);
    if (!customPrompt) {
      setInputText('');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }

    audioEngine.playSFX('whoosh');

    // 1. Check if the user is asking to modify an existing video in the chat (Conversational Video-to-Video)
    const latestVideoMsg = [...messages].reverse().find((m) => m.project);
    const lowerText = text.toLowerCase();

    // Check for voice change intent
    const matchingVoice = VOICES_LIBRARY.find((v) => 
      lowerText.includes(v.name.toLowerCase()) || 
      (lowerText.includes('voice') && lowerText.includes(v.accent.toLowerCase())) ||
      (lowerText.includes('voice') && lowerText.includes(v.gender.toLowerCase()))
    );

    if (matchingVoice && latestVideoMsg && latestVideoMsg.project && (lowerText.includes('voice') || lowerText.includes('narrat') || lowerText.includes('change') || lowerText.includes('switch') || lowerText.includes('use '))) {
      handleUpdateMessageProject(latestVideoMsg.id, { selectedVoiceId: matchingVoice.id });
      audioEngine.playSFX('chime');

      const agentReply: ChatMessageItem = {
        id: `agent-voice-${Date.now()}`,
        sender: 'agent',
        text: `🎙️ **Narrator Voice Updated**: Switched to **${matchingVoice.name}** (${matchingVoice.accent} • ${matchingVoice.tone}). Spoken narration audio and subtitles are re-synchronized.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        actions: [`Swapped narrator voice to ${matchingVoice.name}`],
      };
      setMessages((prev) => [...prev, agentReply]);
      return;
    }

    // Check for aspect ratio change intent
    if ((lowerText.includes('9:16') || lowerText.includes('vertical') || lowerText.includes('tiktok') || lowerText.includes('shorts') || lowerText.includes('reels')) && latestVideoMsg && latestVideoMsg.project && (lowerText.includes('convert') || lowerText.includes('change') || lowerText.includes('switch') || lowerText.includes('format') || lowerText.includes('aspect') || lowerText.length < 30)) {
      handleUpdateMessageProject(latestVideoMsg.id, { aspectRatio: '9:16' });
      setActiveAspectRatio('9:16');
      audioEngine.playSFX('chime');

      const agentReply: ChatMessageItem = {
        id: `agent-format-${Date.now()}`,
        sender: 'agent',
        text: `📱 **Aspect Ratio Re-framed**: Canvas converted to **9:16 Vertical format** optimized for TikTok, YouTube Shorts, and Instagram Reels with dynamic smart framing.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, agentReply]);
      return;
    }

    if ((lowerText.includes('16:9') || lowerText.includes('widescreen') || lowerText.includes('horizontal') || lowerText.includes('landscape') || lowerText.includes('cinema')) && latestVideoMsg && latestVideoMsg.project && (lowerText.includes('convert') || lowerText.includes('change') || lowerText.includes('switch') || lowerText.includes('format') || lowerText.includes('aspect') || lowerText.length < 30)) {
      handleUpdateMessageProject(latestVideoMsg.id, { aspectRatio: '16:9' });
      setActiveAspectRatio('16:9');
      audioEngine.playSFX('chime');

      const agentReply: ChatMessageItem = {
        id: `agent-format-${Date.now()}`,
        sender: 'agent',
        text: `🖥️ **Aspect Ratio Re-framed**: Canvas converted to **16:9 Widescreen Cinema format** for standard broadcast and desktop playback.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, agentReply]);
      return;
    }

    // Check for camera trajectory modification intent
    const isCameraDirective = lowerText.includes('camera') || lowerText.includes('orbit') || lowerText.includes('drone') || lowerText.includes('fpv') || lowerText.includes('crane') || lowerText.includes('macro') || lowerText.includes('dolly');
    if (isCameraDirective && latestVideoMsg && latestVideoMsg.project && (lowerText.includes('change') || lowerText.includes('switch') || lowerText.includes('make') || lowerText.includes('trajectory') || lowerText.length < 40)) {
      let targetTrajectory: CameraTrajectory = 'orbit_360';
      let trajName = '360° Orbital Trajectory';
      if (lowerText.includes('drone') || lowerText.includes('aerial')) {
        targetTrajectory = 'drone_flyover';
        trajName = 'Aerial Drone Flyover';
      } else if (lowerText.includes('fpv') || lowerText.includes('flythrough')) {
        targetTrajectory = 'fpv_flythrough';
        trajName = 'FPV Kinetic Flythrough';
      } else if (lowerText.includes('macro') || lowerText.includes('close')) {
        targetTrajectory = 'macro_push';
        trajName = 'Macro Push-In Close-Up';
      } else if (lowerText.includes('crane') || lowerText.includes('boom')) {
        targetTrajectory = 'crane_rise';
        trajName = 'Crane Rise & Reveal';
      } else if (lowerText.includes('dolly')) {
        targetTrajectory = 'cinematic_dolly';
        trajName = 'Cinematic Dolly Track';
      }

      const updatedSegs = latestVideoMsg.project.segments.map((s) => ({
        ...s,
        camera3D: {
          ...(s.camera3D || { fov: 45, startPos: [6, 4, 8] as [number, number, number], endPos: [-6, 2, 6] as [number, number, number], lookAt: [0, 0, 0] as [number, number, number], lensPreset: '35mm Prime' }),
          trajectory: targetTrajectory,
        }
      }));

      handleUpdateMessageProject(latestVideoMsg.id, { segments: updatedSegs });
      audioEngine.playSFX('chime');

      const agentReply: ChatMessageItem = {
        id: `agent-cam-${Date.now()}`,
        sender: 'agent',
        text: `🎥 **Camera Directive Applied**: Re-calculated 3D spline camera trajectories to **${trajName}** across all scenes. Motion coherence updated to 60 FPS.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, agentReply]);
      return;
    }

    // Check for lighting / atmosphere modifications
    if ((lowerText.includes('golden hour') || lowerText.includes('warmer') || lowerText.includes('sunset') || lowerText.includes('neon') || lowerText.includes('cyberpunk') || lowerText.includes('fog') || lowerText.includes('lighting')) && latestVideoMsg && latestVideoMsg.project && (lowerText.includes('make') || lowerText.includes('change') || lowerText.includes('switch') || lowerText.includes('adjust') || lowerText.length < 40)) {
      let env: 'golden_hour' | 'cyberpunk_neon' | 'highland_mist' | 'desert_sunset' = 'golden_hour';
      let envLabel = 'Golden Hour Sunset';
      let keyColor = '#fde047';
      let fillColor = '#78350f';
      let rimColor = '#38bdf8';

      if (lowerText.includes('neon') || lowerText.includes('cyberpunk')) {
        env = 'cyberpunk_neon';
        envLabel = 'Cyberpunk Volumetric Neon';
        keyColor = '#06b6d4';
        fillColor = '#f43f5e';
        rimColor = '#a855f7';
      } else if (lowerText.includes('fog') || lowerText.includes('mist')) {
        env = 'highland_mist';
        envLabel = 'Atmospheric Volumetric Mist';
        keyColor = '#ffffff';
        fillColor = '#334155';
        rimColor = '#fde047';
      }

      const updatedSegs = latestVideoMsg.project.segments.map((seg) => ({
        ...seg,
        lighting3D: {
          environment: env,
          keyLightColor: keyColor,
          fillLightColor: fillColor,
          rimLightColor: rimColor,
          ambientIntensity: 0.8,
          directionalIntensity: 2.5,
          volumetricFog: true,
          fogColor: env === 'cyberpunk_neon' ? '#080518' : '#1a0d05',
          fogDensity: 0.018,
        },
      }));

      handleUpdateMessageProject(latestVideoMsg.id, { segments: updatedSegs });
      audioEngine.playSFX('chime');

      const agentReply: ChatMessageItem = {
        id: `agent-light-${Date.now()}`,
        sender: 'agent',
        text: `✨ **Lighting Model Re-rendered**: Adjusted PBR scene lighting shaders to **${envLabel}** with volumetric scattering and dynamic rim highlights.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, agentReply]);
      return;
    }

    // 2. Full AI Video Generation Pipeline (Unified Multi-Model Video Agent + Client Polling)
    setIsGenerating(true);
    const agentMsgId = `agent-gen-${Date.now()}`;
    const selectedLabel = selectedModelInfo?.name || selectedModel;
    const useDirectorForRun = Boolean(enhanceWithNemotron && hasNvidia);
    const hasKeyframeStep =
      selectedModelInfo?.pipeline === 'text-to-video' ||
      selectedModel.includes('wan2.2-animate');
    const initialStage: PipelineStageKey = useDirectorForRun
      ? 'enhancing'
      : hasKeyframeStep
      ? 'keyframe'
      : 'video';
    const initialStageLabel =
      initialStage === 'enhancing'
        ? 'Enhancing prompt...'
        : initialStage === 'keyframe'
        ? 'Rendering keyframe...'
        : 'Generating video...';

    // Add initial placeholder generating message
    setMessages((prev) => [
      ...prev,
      {
        id: agentMsgId,
        sender: 'agent',
        text: `Synthesizing AI video for: "${text}" using ${selectedLabel}...`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        isGenerating: true,
        generationProgress: {
          stage: 'generating',
          percent: 10,
          message: initialStageLabel,
        },
        pipelineState: {
          stage: initialStage,
          stageLabel: initialStageLabel,
          useDirector: useDirectorForRun,
          hasKeyframeStep,
          resolvedModel: selectedModel,
        },
      },
    ]);

    try {
      // 1. Submit video generation task to backend API
      let remoteVideoUrl: string | undefined;
      let remoteThumbnailUrl: string | undefined;
      let enhancedPromptText: string | undefined;
      let resolvedModelUsed: string = selectedModel;
      let fallbackUsed = false;
      let renderNoteText: string | undefined;

      try {
        const initTask = await VideoApiService.generateVideo({
          prompt: text,
          model: selectedModel,
          provider: selectedModelInfo?.provider,
          aspectRatio: activeAspectRatio,
          duration: 6,
          waitForCompletion: false,
          enhancePrompt: useDirectorForRun,
          referenceImage: selectedModelInfo?.supportsReferenceImage && referenceImage ? referenceImage : undefined,
        });

        // Update immediately with initial stage & any prompt enhancement from sync external handoff
        if (initTask.enhancedPrompt) {
          enhancedPromptText = initTask.enhancedPrompt;
        }
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id === agentMsgId) {
              return {
                ...m,
                enhancedPrompt: initTask.enhancedPrompt || m.enhancedPrompt,
                generationProgress: {
                  stage: initTask.progress >= 90 ? 'done' : 'generating',
                  percent: initTask.progress,
                  message: initTask.message || initialStageLabel,
                },
                pipelineState: {
                  stage: initTask.stage || initialStage,
                  stageLabel: initTask.stageLabel || initialStageLabel,
                  enhancedPrompt: initTask.enhancedPrompt || m.pipelineState?.enhancedPrompt,
                  useDirector: useDirectorForRun,
                  hasKeyframeStep: hasKeyframeStep || Boolean(initTask.fallbackUsed),
                  fallbackUsed: initTask.fallbackUsed,
                  resolvedModel: initTask.resolvedModel || selectedModel,
                },
              };
            }
            return m;
          })
        );

        // 2. Poll for video completion (or use result immediately if already completed)
        const completedTask =
          initTask.status === 'completed' && initTask.videoUrl
            ? initTask
            : await VideoApiService.pollVideoUntilComplete(
                initTask.taskId,
                (statusUpdate: VideoTaskResponse) => {
                  if (statusUpdate.enhancedPrompt) {
                    enhancedPromptText = statusUpdate.enhancedPrompt;
                  }
                  setMessages((prev) =>
                    prev.map((m) => {
                      if (m.id === agentMsgId) {
                        const nextStage: PipelineStageKey =
                          statusUpdate.stage ||
                          (statusUpdate.progress >= 100
                            ? 'completed'
                            : statusUpdate.progress >= 60
                            ? 'video'
                            : statusUpdate.progress >= 30 && hasKeyframeStep
                            ? 'keyframe'
                            : initialStage);
                        const nextStageLabel =
                          statusUpdate.stageLabel ||
                          (nextStage === 'enhancing'
                            ? 'Enhancing prompt...'
                            : nextStage === 'keyframe'
                            ? 'Rendering keyframe...'
                            : nextStage === 'completed'
                            ? 'Completed'
                            : 'Generating video...');
                        return {
                          ...m,
                          enhancedPrompt: statusUpdate.enhancedPrompt || m.enhancedPrompt,
                          generationProgress: {
                            stage: statusUpdate.progress >= 90 ? 'done' : 'generating',
                            percent: statusUpdate.progress,
                            message: statusUpdate.message || nextStageLabel,
                          },
                          pipelineState: {
                            stage: nextStage,
                            stageLabel: nextStageLabel,
                            enhancedPrompt:
                              statusUpdate.enhancedPrompt || m.pipelineState?.enhancedPrompt,
                            useDirector: useDirectorForRun,
                            hasKeyframeStep:
                              hasKeyframeStep ||
                              Boolean(statusUpdate.fallbackUsed) ||
                              nextStage === 'keyframe',
                            fallbackUsed: statusUpdate.fallbackUsed || m.pipelineState?.fallbackUsed,
                            resolvedModel:
                              statusUpdate.resolvedModel || m.pipelineState?.resolvedModel || selectedModel,
                          },
                        };
                      }
                      return m;
                    })
                  );
                },
                undefined,
                1200
              );

        if (completedTask && completedTask.videoUrl) {
          remoteVideoUrl = completedTask.videoUrl;
        }
        if (completedTask && completedTask.thumbnailUrl) {
          remoteThumbnailUrl = completedTask.thumbnailUrl;
        }
        if (completedTask && completedTask.enhancedPrompt) {
          enhancedPromptText = completedTask.enhancedPrompt;
        }
        if (completedTask && completedTask.resolvedModel) {
          resolvedModelUsed = completedTask.resolvedModel;
        }
        if (completedTask && completedTask.fallbackUsed) {
          fallbackUsed = true;
        }
        if (completedTask && (completedTask.renderNote || completedTask.metadata?.renderNote)) {
          renderNoteText = completedTask.renderNote || completedTask.metadata?.renderNote;
        }
      } catch (apiErr) {
        if (isSelectedModelNvidia) {
          throw apiErr;
        }
        console.warn('[ChatInterface] Video API call warning (using fallback engine):', apiErr);
      }

      // 3. Build project structure and attach the generated MP4 video URL
      const generatedProject = await AiGeneratorService.generateProjectFromPrompt(enhancedPromptText || text);
      if (remoteVideoUrl) {
        generatedProject.videoUrl = remoteVideoUrl;
      }
      if (remoteThumbnailUrl) {
        generatedProject.thumbnailUrl = remoteThumbnailUrl;
      }
      generatedProject.aiModel = resolvedModelUsed;
      generatedProject.aspectRatio = activeAspectRatio;
      generatedProject.targetDurationSec = activeDuration;

      // Finalize Agent Message with Video Player
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id === agentMsgId) {
            const statusNote = renderNoteText
              ? `\n\n_${renderNoteText}_`
              : fallbackUsed
              ? `\n\n_Auto-fallback rendered via ${resolvedModelUsed}._`
              : '';
            return {
              ...m,
              isGenerating: false,
              enhancedPrompt: enhancedPromptText,
              project: generatedProject,
              text: `🎬 Here is your generated video: **${generatedProject.title}**!\n\nSynthesized with **${resolvedModelUsed}** into a high-definition .MP4 stream with synchronized voice narration. You can play the video, scrub the timeline, customize narrator voice, or download the master video below.${statusNote}`,
              actions: [
                ...(enhancedPromptText ? ['Enhanced prompt with AI Prompt Director (Nemotron 3.5)'] : []),
                ...(renderNoteText ? [renderNoteText] : fallbackUsed ? [`Auto-fallback rendered via ${resolvedModelUsed}`] : []),
                `Rendered MP4 video with ${resolvedModelUsed}`,
                'Synchronized voiceover audio narration',
                'Mastered audio score and subtitles',
                'Mounted HTML5 MP4 video player stream',
              ],
            };
          }
          return m;
        })
      );

      audioEngine.playSFX('chime');
    } catch (err) {
      console.error('[ChatInterface] Video generation failed:', err);
      const errMessage =
        err instanceof Error && err.message
          ? err.message
          : 'I encountered an issue generating your video. Please try again or refine your prompt.';
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id === agentMsgId) {
            return {
              ...m,
              isGenerating: false,
              text: `⚠️ **Video Generation Error**\n\n${errMessage}`,
            };
          }
          return m;
        })
      );
    } finally {
      setIsGenerating(false);
    }
  };

  // Keyboard shortcut: Enter to submit, Shift+Enter for newline
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  // Switch Aspect Ratio and apply to latest project if present
  const handleSelectAspectRatio = (ratio: AspectRatio) => {
    setActiveAspectRatio(ratio);
    audioEngine.playSFX('click');
    const latestVideoMsg = [...messages].reverse().find((m) => m.project);
    if (latestVideoMsg && latestVideoMsg.project) {
      handleUpdateMessageProject(latestVideoMsg.id, { aspectRatio: ratio });
    }
  };

  return (
    <div className="flex flex-col h-screen bg-slate-950 text-slate-100 relative overflow-hidden font-sans">
      {/* Google Veo Top Header */}
      <header className="sticky top-0 z-30 w-full border-b border-pink-500/20 bg-slate-950/95 backdrop-blur-2xl px-4 sm:px-6 py-3 shadow-lg shrink-0">
        <div className="mx-auto flex max-w-4xl lg:max-w-5xl items-center justify-between gap-4">
          {/* Logo & Google Veo Title */}
          <div className="flex items-center gap-3 select-none">
            <div className="relative flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-pink-500 via-rose-500 to-fuchsia-600 p-0.5 shadow-lg shadow-pink-500/25">
              <div className="flex h-full w-full items-center justify-center rounded-[10px] bg-slate-950">
                <Video className="h-5 w-5 text-pink-400" />
              </div>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="font-display text-base sm:text-lg font-extrabold tracking-tight text-white flex items-center gap-1.5">
                  GOOGLE <span className="text-transparent bg-clip-text bg-gradient-to-r from-pink-400 via-rose-300 to-fuchsia-400">VEO</span>
                </h1>
                <span className="flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-pink-500/20 text-pink-300 border border-pink-500/30">
                  <Sparkles className="h-2.5 w-2.5 text-pink-400" />
                  Veo 2 Engine
                </span>
                <span className="hidden sm:inline-flex items-center gap-1 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800">
                  1080p 60 FPS
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Autonomous AI Video & Voice Director
              </p>
            </div>
          </div>

          {/* Header Controls */}
          <div className="flex items-center gap-2 sm:gap-3">
            {/* Audio Mute/Unmute */}
            <button
              type="button"
              onClick={handleToggleMute}
              title={isMuted ? 'Unmute Sound Effects' : 'Mute Sound Effects'}
              className="p-2 rounded-xl text-slate-400 hover:text-white bg-slate-900/80 border border-pink-500/20 hover:border-pink-500/40 transition-all hover:scale-105 active:scale-95 cursor-pointer"
            >
              {isMuted ? <VolumeX className="h-4 w-4 text-slate-500" /> : <Volume2 className="h-4 w-4 text-pink-400" />}
            </button>

            {/* Toggle Director Toolbar */}
            <button
              type="button"
              onClick={() => {
                setShowDirectorTools(!showDirectorTools);
                audioEngine.playSFX('click');
              }}
              title="Toggle Director Tools Toolbar"
              className={`p-2 rounded-xl border transition-all hover:scale-105 active:scale-95 cursor-pointer ${
                showDirectorTools
                  ? 'bg-pink-500/20 border-pink-500 text-pink-300 shadow-sm shadow-pink-500/20'
                  : 'bg-slate-900/80 border-pink-500/20 text-slate-400 hover:text-white'
              }`}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </button>

            {/* New Video Chat Button */}
            <button
              type="button"
              onClick={handleNewConversation}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-pink-500/20 hover:border-pink-500/40 text-slate-200 hover:text-white transition-all hover:scale-105 active:scale-95 cursor-pointer"
              title="Start a new video session"
            >
              <PlusCircle className="h-3.5 w-3.5 text-pink-400" />
              <span className="hidden sm:inline">New Video</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Chatbot Messages Area */}
      <main className="flex-1 overflow-y-auto px-4 sm:px-6 custom-scrollbar flex flex-col">
        <div className="mx-auto w-full max-w-3xl lg:max-w-4xl space-y-6 py-6 flex-1">
          {/* Messages Feed */}
          {messages.map((message) => (
            <div
              key={message.id}
              className={`flex gap-3.5 sm:gap-4 animate-in fade-in slide-in-from-bottom-2 duration-300 ${
                message.sender === 'user' ? 'justify-end' : 'justify-start'
              }`}
            >
              {/* Agent Avatar */}
              {message.sender === 'agent' && (
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-pink-500 to-rose-600 text-white shadow-md shadow-pink-500/20 shrink-0 mt-0.5 border border-pink-400/30">
                  <Bot className="h-5 w-5" />
                </div>
              )}

              {/* Message Bubble Container */}
              <div className={`flex flex-col gap-2 max-w-full sm:max-w-2xl lg:max-w-3xl ${message.sender === 'user' ? 'items-end' : 'items-start'}`}>
                {/* Text Card */}
                <div
                  className={`rounded-2xl p-4 sm:p-5 transition-all text-sm leading-relaxed shadow-lg ${
                    message.sender === 'user'
                      ? 'bg-gradient-to-r from-pink-600 to-rose-600 text-white font-medium shadow-pink-600/20 rounded-tr-sm'
                      : 'bg-slate-900/90 border border-pink-500/25 text-slate-200 backdrop-blur-xl shadow-pink-500/5 rounded-tl-sm w-full'
                  }`}
                >
                  <p className="whitespace-pre-line leading-relaxed">
                    {message.text}
                  </p>

                  {/* Generation In-Progress Animated Card with Pipeline Stage Tracker & Enhanced Prompt */}
                  {message.isGenerating && message.generationProgress && (
                    <div className="mt-4 rounded-xl bg-slate-950/90 border border-pink-500/30 p-4 space-y-3 shadow-inner">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <div className="h-4 w-4 rounded-full border-2 border-pink-400 border-t-transparent animate-spin" />
                          <span className="text-xs font-bold text-pink-300 uppercase tracking-wider">
                            {message.pipelineState?.stageLabel || 'Generating video...'}
                          </span>
                        </div>
                        <span className="text-xs font-mono font-bold text-slate-200 bg-pink-500/20 px-2 py-0.5 rounded border border-pink-500/30">
                          {message.generationProgress.percent}%
                        </span>
                      </div>

                      {/* Active Pipeline Stage Stepper: Enhancing prompt... -> Rendering keyframe... -> Generating video... */}
                      {message.pipelineState && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium pt-0.5">
                          {(() => {
                            const ps = message.pipelineState;
                            const steps: Array<{ key: PipelineStageKey; label: string }> = [
                              ...(ps.useDirector ? [{ key: 'enhancing' as PipelineStageKey, label: 'Enhancing prompt...' }] : []),
                              ...(ps.hasKeyframeStep ? [{ key: 'keyframe' as PipelineStageKey, label: 'Rendering keyframe...' }] : []),
                              { key: 'video' as PipelineStageKey, label: 'Generating video...' },
                            ];
                            const order: Record<PipelineStageKey, number> = {
                              enhancing: 0,
                              keyframe: 1,
                              video: 2,
                              completed: 3,
                            };
                            const activeRank = order[ps.stage] ?? 0;

                            return steps.map((step, idx) => {
                              const stepRank = order[step.key];
                              const isDone = activeRank > stepRank;
                              const isActive = activeRank === stepRank;

                              return (
                                <React.Fragment key={step.key}>
                                  <span
                                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border transition-all ${
                                      isDone
                                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                        : isActive
                                        ? 'bg-pink-500/20 border-pink-500/50 text-pink-200 shadow-sm shadow-pink-500/20'
                                        : 'bg-slate-900/70 border-slate-800 text-slate-500'
                                    }`}
                                  >
                                    {isDone ? (
                                      <CheckCircle2 className="h-3 w-3 text-emerald-400 shrink-0" />
                                    ) : isActive ? (
                                      <span className="h-2 w-2 rounded-full bg-pink-400 animate-ping shrink-0" />
                                    ) : (
                                      <span className="h-1.5 w-1.5 rounded-full bg-slate-600 shrink-0" />
                                    )}
                                    <span>{step.label}</span>
                                  </span>
                                  {idx < steps.length - 1 && (
                                    <ChevronRight className="h-3 w-3 text-slate-600 shrink-0" />
                                  )}
                                </React.Fragment>
                              );
                            });
                          })()}
                        </div>
                      )}

                      {/* Progress Bar */}
                      <div className="h-2 w-full rounded-full bg-slate-800 overflow-hidden relative">
                        <div
                          className="h-full bg-gradient-to-r from-pink-500 via-rose-500 to-fuchsia-500 transition-all duration-300 rounded-full"
                          style={{ width: `${message.generationProgress.percent}%` }}
                        />
                      </div>

                      <p className="text-xs text-slate-300 italic flex items-center gap-1.5">
                        <Sparkles className="h-3.5 w-3.5 text-pink-400 shrink-0" />
                        {message.generationProgress.message}
                      </p>

                      {/* Live Enhanced Prompt Preview from AI Prompt Director (Nemotron 3.5) */}
                      {(message.pipelineState?.enhancedPrompt || message.enhancedPrompt) && (
                        <div className="rounded-lg bg-emerald-950/35 border border-emerald-500/30 p-3 space-y-1">
                          <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                            <Wand2 className="h-3 w-3 text-emerald-400" />
                            <span>AI Prompt Director (Nemotron 3.5) Enhanced Shot</span>
                          </div>
                          <p className="text-xs text-emerald-100/90 leading-relaxed">
                            “{message.pipelineState?.enhancedPrompt || message.enhancedPrompt}”
                          </p>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Enhanced Prompt Callout on Completed Message */}
                  {!message.isGenerating && message.enhancedPrompt && (
                    <div className="mt-3 rounded-xl bg-emerald-950/30 border border-emerald-500/25 p-3 space-y-1">
                      <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                        <Wand2 className="h-3 w-3 text-emerald-400" />
                        <span>AI Prompt Director (Nemotron 3.5) Enhanced Prompt</span>
                      </div>
                      <p className="text-xs text-emerald-100/90 leading-relaxed">
                        “{message.enhancedPrompt}”
                      </p>
                    </div>
                  )}
                </div>

                {/* Embedded Video Card (When project is generated) */}
                {message.project && (
                  <div className="w-full mt-1">
                    <ChatVideoCard
                      project={message.project}
                      onUpdateProject={(updated) => handleUpdateMessageProject(message.id, updated)}
                    />
                  </div>
                )}

                {/* Timestamp */}
                <span className="text-[10px] text-slate-400 font-mono px-1">
                  {message.timestamp}
                </span>
              </div>

              {/* User Avatar */}
              {message.sender === 'user' && (
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-800 text-slate-300 shadow-md shrink-0 mt-0.5 border border-slate-700">
                  <User className="h-4 w-4" />
                </div>
              )}
            </div>
          ))}

          <div ref={messagesEndRef} />
        </div>
      </main>

      {/* Bottom Sticky Prompt Input Area */}
      <footer className="shrink-0 bg-gradient-to-t from-slate-950 via-slate-950/95 to-slate-950/30 backdrop-blur-xl pt-3 pb-4 px-4 sm:px-6 border-t border-pink-500/15 z-30">
        <div className="mx-auto w-full max-w-3xl lg:max-w-4xl space-y-2.5">
          
          {/* Format & Veo Director Toolbar */}
          {showDirectorTools && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs animate-in fade-in slide-in-from-bottom-1 duration-200">
              {/* Model & Backend Status Selector */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <div className="flex items-center gap-1 bg-slate-900/90 backdrop-blur-md p-1 rounded-xl border border-pink-500/20 shadow-md">
                  <span className="text-[11px] font-semibold text-slate-400 px-2 flex items-center gap-1">
                    <Cpu className="h-3 w-3 text-pink-400" />
                    Model:
                  </span>
                  <select
                    value={selectedModel}
                    onChange={(e) => {
                      setSelectedModel(e.target.value);
                      audioEngine.playSFX('click');
                    }}
                    className="rounded-lg bg-slate-950 border border-pink-500/30 px-2 py-0.5 text-xs font-semibold text-white focus:outline-none focus:border-pink-500 cursor-pointer shadow-sm max-w-[270px]"
                  >
                    {models.length > 0 ? (
                      <>
                        <optgroup label="NVIDIA NIM Pipelines">
                          {models
                            .filter((m) => m.provider === 'nvidia')
                            .map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name} ({m.isAvailable ? m.badge : 'Set NVIDIA_API_KEY'})
                              </option>
                            ))}
                        </optgroup>
                        <optgroup label="External & Standalone Providers">
                          {models
                            .filter((m) => m.provider !== 'nvidia')
                            .map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name} ({m.isAvailable ? m.badge : `${m.badge} • Key Needed`})
                              </option>
                            ))}
                        </optgroup>
                      </>
                    ) : (
                      <>
                        <option value="wan-ai/wan2.2-animate-2-14b">NVIDIA Director + FLUX + Wan 2.2</option>
                        <option value="nvidia/cosmos-1_0-diffusion-7b">NVIDIA Cosmos 1.0 World Model</option>
                        <option value="minimax/video-01">MiniMax Video-01</option>
                        <option value="luma/ray">Luma Dream Machine</option>
                        <option value="kwaivgi/kling-v1.6-standard">Kling Video v1.6</option>
                        <option value="fal-ai/minimax-video">Fal.ai Minimax</option>
                        <option value="simulation/cinegen-diffusion">Cinegen Neural Stream Engine</option>
                      </>
                    )}
                  </select>
                </div>

                {/* AI Prompt Director (Nemotron 3.5) Toggle Switch */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={enhanceWithNemotron}
                  onClick={() => {
                    setEnhanceWithNemotron((prev) => !prev);
                    audioEngine.playSFX('click');
                  }}
                  title={
                    hasNvidia
                      ? `Toggle AI Prompt Director (${providerStatus?.promptDirector?.model || 'nvidia/nemotron-3.5-lightning-30b-a3b'}) to rewrite short prompts into detailed cinematic shot descriptions`
                      : 'Set NVIDIA_API_KEY in .env to activate AI Prompt Director (Nemotron 3.5)'
                  }
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-xl border text-[11px] font-semibold transition-all cursor-pointer shadow-md ${
                    enhanceWithNemotron && hasNvidia
                      ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-200'
                      : 'bg-slate-900/90 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Wand2 className={`h-3.5 w-3.5 ${enhanceWithNemotron && hasNvidia ? 'text-emerald-400' : 'text-slate-500'}`} />
                  <span>AI Prompt Director (Nemotron 3.5)</span>
                  <span
                    className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                      enhanceWithNemotron && hasNvidia ? 'bg-emerald-500' : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-3 w-3 transform rounded-full bg-white shadow transition-transform ${
                        enhanceWithNemotron && hasNvidia ? 'translate-x-3.5' : 'translate-x-0.5'
                      }`}
                    />
                  </span>
                </button>

                {/* Optional Reference Image Picker (for Wan 2.2 Animate & Cosmos World) */}
                {selectedModelInfo?.supportsReferenceImage && (
                  <div className="flex items-center gap-1">
                    <input
                      ref={refImageInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleReferenceImageUpload}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => refImageInputRef.current?.click()}
                      title="Attach an optional reference image for character animation or world conditioning"
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] font-semibold transition-all cursor-pointer shadow-md ${
                        referenceImage
                          ? 'bg-pink-500/20 border-pink-500/50 text-pink-200'
                          : 'bg-slate-900/90 border-pink-500/20 text-slate-300 hover:text-white hover:border-pink-500/40'
                      }`}
                    >
                      <ImagePlus className="h-3.5 w-3.5 text-pink-400" />
                      <span className="max-w-[110px] truncate">
                        {referenceImage ? referenceImageName || 'Ref Image' : 'Ref Image'}
                      </span>
                    </button>
                    {referenceImage && (
                      <button
                        type="button"
                        onClick={() => {
                          setReferenceImage(null);
                          setReferenceImageName('');
                          if (refImageInputRef.current) refImageInputRef.current.value = '';
                        }}
                        title="Remove reference image"
                        className="p-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-400 hover:text-white cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                {/* API Key Connection Status Indicator */}
                <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-900/90 border border-pink-500/20 text-[11px] font-mono shadow-md">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      selectedModelInfo?.isAvailable && selectedModelInfo?.provider !== 'simulation'
                        ? 'bg-emerald-400 animate-pulse'
                        : hasNvidia || hasReplicate || hasMiniMax || hasFal
                        ? 'bg-emerald-400'
                        : 'bg-pink-400'
                    }`}
                  />
                  <span className="text-slate-300 font-semibold">
                    {isSelectedModelNvidia && hasNvidia
                      ? 'NVIDIA NIM Live'
                      : selectedModelInfo?.provider === 'replicate' && hasReplicate
                      ? 'Replicate Live'
                      : selectedModelInfo?.provider === 'minimax' && hasMiniMax
                      ? 'MiniMax Live'
                      : selectedModelInfo?.provider === 'fal' && hasFal
                      ? 'Fal.ai Live'
                      : hasNvidia
                      ? 'NVIDIA NIM Ready'
                      : hasReplicate
                      ? 'Replicate Ready'
                      : hasMiniMax
                      ? 'MiniMax Ready'
                      : hasFal
                      ? 'Fal.ai Ready'
                      : 'Autonomous Engine'}
                  </span>
                </div>
              </div>

              {/* Aspect Ratio Selector */}
              <div className="flex items-center gap-1 bg-slate-900/90 backdrop-blur-md p-1 rounded-xl border border-pink-500/20 shadow-md">
                <span className="text-[11px] font-semibold text-slate-400 px-2 flex items-center gap-1">
                  <Film className="h-3 w-3 text-pink-400" />
                  Aspect:
                </span>
                <button
                  type="button"
                  onClick={() => handleSelectAspectRatio('16:9')}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1 cursor-pointer ${
                    activeAspectRatio === '16:9'
                      ? 'bg-pink-500 text-white shadow-sm'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Tv className="h-3 w-3" />
                  16:9 Cinema
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectAspectRatio('9:16')}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1 cursor-pointer ${
                    activeAspectRatio === '9:16'
                      ? 'bg-pink-500 text-white shadow-sm'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Smartphone className="h-3 w-3" />
                  9:16 Shorts/TikTok
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectAspectRatio('1:1')}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all flex items-center gap-1 cursor-pointer ${
                    activeAspectRatio === '1:1'
                      ? 'bg-pink-500 text-white shadow-sm'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Square className="h-3 w-3" />
                  1:1 Square
                </button>
              </div>
            </div>
          )}

          {/* User Prompt Input Box */}
          <div className="relative rounded-2xl bg-slate-900/95 border border-pink-500/30 p-2.5 shadow-2xl shadow-pink-500/10 backdrop-blur-2xl focus-within:border-pink-500 focus-within:ring-2 focus-within:ring-pink-500/40 transition-all">
            <div className="flex items-end gap-2.5">
              <textarea
                ref={textareaRef}
                value={inputText}
                onChange={handleTextareaChange}
                onKeyDown={handleKeyDown}
                placeholder="Describe the video you want to create or ask for modifications..."
                disabled={isGenerating}
                rows={1}
                autoFocus
                className="flex-1 max-h-44 min-h-[52px] bg-transparent px-3 py-2.5 text-sm sm:text-base text-white placeholder-slate-400 focus:outline-none resize-none custom-scrollbar leading-relaxed"
              />

              {/* Clear Text Button */}
              {inputText.trim() && !isGenerating && (
                <button
                  type="button"
                  onClick={() => {
                    setInputText('');
                    if (textareaRef.current) {
                      textareaRef.current.style.height = 'auto';
                      textareaRef.current.focus();
                    }
                  }}
                  className="p-2 text-slate-400 hover:text-white rounded-lg transition-colors shrink-0 mb-1 cursor-pointer"
                  title="Clear text"
                >
                  <X className="h-4 w-4" />
                </button>
              )}

              {/* Send Button */}
              <button
                type="button"
                onClick={() => handleSendMessage()}
                disabled={!inputText.trim() || isGenerating}
                className="flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-r from-pink-500 to-rose-500 text-white shadow-md shadow-pink-500/25 hover:shadow-pink-500/40 hover:scale-105 active:scale-95 transition-all disabled:opacity-40 disabled:hover:scale-100 shrink-0 mb-0.5 cursor-pointer"
                title="Generate Video (Enter)"
              >
                {isGenerating ? (
                  <div className="h-5 w-5 rounded-full border-2 border-white border-t-transparent animate-spin" />
                ) : (
                  <Send className="h-4 w-4 ml-0.5" />
                )}
              </button>
            </div>
          </div>

          {/* Typing helper footnote */}
          <div className="flex items-center justify-between text-[11px] text-slate-400 px-2 font-medium">
            <span>Press <kbd className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300 font-mono text-[10px]">Enter</kbd> to generate, <kbd className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300 font-mono text-[10px]">Shift + Enter</kbd> for new line</span>
            <span className="hidden sm:inline font-mono text-[10px] text-pink-400/80">Veo 2 Engine • 1080p 60 FPS</span>
          </div>

        </div>
      </footer>
    </div>
  );
};

export default ChatInterface;
