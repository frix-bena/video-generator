import React from 'react';
import { AppShell } from './components/layout/AppShell.tsx';
import { VideoStudio } from './components/create/VideoStudio.tsx';
import { WorldR2Studio } from './components/world/WorldR2Studio.tsx';
import { VideoEditStudio } from './components/edit/VideoEditStudio.tsx';
import { AudioStudio } from './components/audio/AudioStudio.tsx';
import { ImageStudio } from './components/image/ImageStudio.tsx';
import { CinegenCanvas } from './components/canvas/CinegenCanvas.tsx';
import { GrowthStudio } from './components/growth/GrowthStudio.tsx';
import { TemplatesHub } from './components/templates/TemplatesHub.tsx';
import { ApiCliDocs } from './components/docs/ApiCliDocs.tsx';
import { useStudioStore } from './state/studioStore.ts';

export function App() {
  const { activeTab } = useStudioStore();

  const renderWorkspace = () => {
    switch (activeTab) {
      case 'video':
        return <VideoStudio />;
      case 'world':
        return <WorldR2Studio />;
      case 'edit':
        return <VideoEditStudio />;
      case 'audio':
        return <AudioStudio />;
      case 'image':
        return <ImageStudio />;
      case 'canvas':
        return <CinegenCanvas />;
      case 'growth':
        return <GrowthStudio />;
      case 'templates':
        return <TemplatesHub />;
      case 'docs':
        return <ApiCliDocs />;
      default:
        return <VideoStudio />;
    }
  };

  return <AppShell>{renderWorkspace()}</AppShell>;
}

export default App;
