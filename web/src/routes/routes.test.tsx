import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientContext } from '@/api/client';
import { mockClient } from '@/test/mockClient';
import Home from './Home';
import LoggedIn from './LoggedIn';
import Logout from './Logout';

const navigate = vi.fn();
const auth = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useSearch: () => ({}),
}));
vi.mock('react-oidc-context', () => ({ useAuth: () => auth.state }));

beforeEach(() => {
  navigate.mockClear();
});

describe('LoggedIn / Logout', () => {
  it('sends the user home once the code exchange settles', () => {
    auth.state = { isLoading: false };
    render(<LoggedIn />);
    expect(screen.getByText(/Signing in/)).toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith({ to: '/', search: {} });
  });

  it('waits while the exchange is still loading', () => {
    auth.state = { isLoading: true };
    render(<LoggedIn />);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('bounces home after logout', () => {
    render(<Logout />);
    expect(screen.getByText(/Signing out/)).toBeInTheDocument();
    expect(navigate).toHaveBeenCalledWith({ to: '/', search: {} });
  });
});

describe('Home', () => {
  it('shows a loading state, then a sign-in screen when signed out', async () => {
    auth.state = { isLoading: true };
    const { rerender } = render(<Home />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();

    const signinRedirect = vi.fn();
    auth.state = { isLoading: false, isAuthenticated: false, signinRedirect };
    rerender(<Home />);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(signinRedirect).toHaveBeenCalled();
  });

  it('surfaces auth errors', () => {
    auth.state = { isLoading: false, error: new Error('Network down'), signinRedirect: vi.fn() };
    render(<Home />);
    expect(screen.getByRole('alert')).toHaveTextContent('Network down');
  });

  it('renders the workspace when signed in', async () => {
    auth.state = {
      isLoading: false,
      isAuthenticated: true,
      user: { profile: { email: 'me@example.com' } },
    };
    render(
      <ClientContext.Provider value={mockClient()}>
        <Home />
      </ClientContext.Provider>,
    );
    expect(await screen.findByText('me@example.com')).toBeInTheDocument();
  });
});
