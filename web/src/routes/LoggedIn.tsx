import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useAuth } from 'react-oidc-context';
import { Spinner } from '@/components/Spinner';

/**
 * OIDC redirect callback target. react-oidc-context completes the code exchange in the
 * background; once it settles we send the user home.
 */
function LoggedIn() {
  const auth = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!auth.isLoading) void navigate({ to: '/', search: {} });
  }, [auth.isLoading, navigate]);

  return (
    <div className="flex h-full items-center justify-center gap-2 p-8 text-muted-foreground">
      <Spinner /> Signing in…
    </div>
  );
}

export default LoggedIn;
