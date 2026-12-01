import { KittenNoteClient } from '@kittennote/core';
import { createContext, useContext } from 'react';
import Config from '@/config/config';
import { getIdToken } from './auth-token';

export const ClientContext = createContext<KittenNoteClient | null>(null);

let defaultClient: KittenNoteClient | undefined;

/** The real client: base URL from config, Cognito ID token from <AuthTokenSync>. */
export function getDefaultClient(): KittenNoteClient {
  defaultClient ??= new KittenNoteClient({
    baseUrl: Config.apiUrl,
    getToken: () => {
      const token = getIdToken();
      if (!token) throw new Error('Not signed in');
      return token;
    },
  });
  return defaultClient;
}

/** All API calls go through this — tests inject a mock via <ClientContext.Provider>. */
export function useClient(): KittenNoteClient {
  return useContext(ClientContext) ?? getDefaultClient();
}

/** Human-readable message for a failed API call. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong.';
}
