import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme } from '@/lib/theme';
import '@/index.css';
import { EmbedApp } from './EmbedApp';

// Follow the host's appearance (WKWebView reports prefers-color-scheme).
applyTheme('system');
window
  .matchMedia?.('(prefers-color-scheme: dark)')
  .addEventListener('change', () => applyTheme('system'));

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Root element #root not found');

const toolbar = new URLSearchParams(window.location.search).get('toolbar') === '1';
createRoot(rootElement).render(
  <StrictMode>
    <EmbedApp toolbar={toolbar} />
  </StrictMode>,
);
