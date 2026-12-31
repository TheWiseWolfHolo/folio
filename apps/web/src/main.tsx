import React from 'react';
import { createRoot } from 'react-dom/client';

// Self-hosted 3-voice WOFF2 typography (ZERO external CDN calls, works offline & in China)
import '@fontsource/instrument-serif/400.css';
import '@fontsource/instrument-serif/400-italic.css';
import '@fontsource/inter-tight/400.css';
import '@fontsource/inter-tight/500.css';
import '@fontsource/inter-tight/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';

import './styles/tokens.css';
import './styles/app.css';
import './styles/library.css';
import { App } from './App';
import { MiniFloatView } from './components/MiniFloatView';

const isMiniFloat =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mini') === '1';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isMiniFloat ? <MiniFloatView /> : <App />}
  </React.StrictMode>
);
