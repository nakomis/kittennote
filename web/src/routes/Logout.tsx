import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { Spinner } from '@/components/Spinner';

/** Post-logout landing route; bounces the user back home. */
function Logout() {
  const navigate = useNavigate();

  useEffect(() => {
    void navigate({ to: '/', search: {} });
  }, [navigate]);

  return (
    <div className="flex h-full items-center justify-center gap-2 p-8 text-muted-foreground">
      <Spinner /> Signing out…
    </div>
  );
}

export default Logout;
