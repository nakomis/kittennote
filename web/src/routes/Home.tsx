import { useNavigate, useSearch } from '@tanstack/react-router';
import { useAuth } from 'react-oidc-context';
import { SignInScreen } from '@/components/SignInScreen';
import { Spinner } from '@/components/Spinner';
import { type Nav, Workspace } from '@/components/Workspace';
import { signOut } from '@/lib/auth';

function Home() {
  const auth = useAuth();
  const navigate = useNavigate();
  const search = useSearch({ from: '/' }) as Nav;

  if (auth.isLoading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-muted-foreground">
        <Spinner /> Loading…
      </div>
    );
  }
  if (auth.error) {
    return <SignInScreen error={auth.error.message} onSignIn={() => void auth.signinRedirect()} />;
  }
  if (!auth.isAuthenticated) {
    return <SignInScreen onSignIn={() => void auth.signinRedirect()} />;
  }

  return (
    <Workspace
      nav={search}
      onNav={(next) => void navigate({ to: '/', search: next })}
      userEmail={auth.user?.profile.email}
      onSignOut={() => signOut(auth)}
    />
  );
}

export default Home;
