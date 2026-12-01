import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from 'react-oidc-context';
import AuthTokenSync from '@/components/AuthTokenSync';
import { oidcConfig } from '@/lib/auth';
import { applyTheme } from '@/lib/theme';
import { router } from '@/router';
import './index.css';

applyTheme();
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found');
}

createRoot(rootElement).render(
  <StrictMode>
    <AuthProvider {...oidcConfig}>
      <AuthTokenSync />
      <RouterProvider router={router} />
    </AuthProvider>
  </StrictMode>,
);
