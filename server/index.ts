import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createApiRouter } from './apiRouter.ts';
import { videoAgent } from './services/videoAgent.ts';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: '15mb' }));

// Mount API router at /api
app.use('/api', createApiRouter());

// Root health check endpoint
app.get('/health', (_req, res) => {
  res.json({
    status: 'online',
    service: 'Cinegen AI Video Generation Backend',
    timestamp: new Date().toISOString(),
  });
});

app.listen(PORT, () => {
  const status = videoAgent.getProviderStatus();
  const cfg = videoAgent.getConfig();
  console.log(`[Cinegen Backend] Server running on http://localhost:${PORT}`);
  console.log(`[Cinegen Backend] Provider status: http://localhost:${PORT}/api/providers`);
  console.log(`[Cinegen Backend] NVIDIA NIM Active: ${status.hasNvidiaKey}`);
  console.log(`[Cinegen Backend] NVIDIA Integrate URL: ${cfg.nvidiaIntegrateBaseUrl}`);
  console.log(`[Cinegen Backend] NVIDIA GenAI URL: ${cfg.nvidiaGenaiBaseUrl}`);
  console.log(`[Cinegen Backend] Default Provider/Model: ${cfg.defaultProvider} / ${cfg.defaultVideoModel}`);
  console.log(`[Cinegen Backend] AI Prompt Director (${cfg.nvidiaDirectorModel}): ${cfg.enablePromptDirector}`);
  console.log(`[Cinegen Backend] Replicate Active: ${status.hasReplicateToken} | MiniMax Active: ${status.hasMiniMaxKey} | Fal.ai Active: ${status.hasFalKey}`);
});
