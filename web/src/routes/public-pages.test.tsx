import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Footer } from '@/components/Footer';
import { SignInScreen } from '@/components/SignInScreen';
import Privacy from './Privacy';
import Support from './Support';

describe('public pages (no sign-in)', () => {
  it('renders the privacy policy with contact details', () => {
    render(<Privacy />);
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy policy' })).toBeInTheDocument();
    expect(screen.getByText(/Last updated 1 December 2026/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'support@nakomis.com' })).toHaveAttribute(
      'href',
      'mailto:support@nakomis.com',
    );
    expect(
      screen.getByRole('link', { name: 'https://github.com/nakomis/kittennote/issues' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Support' })).toHaveAttribute('href', '/support');
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/');
  });

  it('renders the support page with FAQs and contact details', () => {
    render(<Support />);
    expect(screen.getByRole('heading', { level: 1, name: 'Support' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /conflict copy/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /import from Evernote/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'support@nakomis.com' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /privacy/i })[0]).toHaveAttribute(
      'href',
      '/privacy',
    );
  });

  it('is linked from the sign-in screen and the footer', () => {
    const { unmount } = render(<SignInScreen onSignIn={() => {}} />);
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
    expect(screen.getByRole('link', { name: 'Support' })).toHaveAttribute('href', '/support');
    unmount();
    render(<Footer />);
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
    expect(screen.getByRole('link', { name: 'Support' })).toHaveAttribute('href', '/support');
  });
});
