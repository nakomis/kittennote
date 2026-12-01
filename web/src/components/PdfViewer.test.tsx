import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PdfViewer } from './PdfViewer';

describe('PdfViewer', () => {
  it('sandboxes the iframe with allow-scripts only — never allow-same-origin', () => {
    render(<PdfViewer url="https://files.example/a.pdf" filename="a.pdf" onClose={() => {}} />);
    const frame = screen.getByTitle('a.pdf');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('src')).toBe('https://files.example/a.pdf');
  });

  it('closes on request and offers a new-tab link without opener access', async () => {
    const onClose = vi.fn();
    render(<PdfViewer url="https://files.example/a.pdf" filename="a.pdf" onClose={onClose} />);
    expect(screen.getByRole('link', { name: /open in new tab/i })).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
    await userEvent.click(screen.getByRole('button', { name: /close viewer/i }));
    expect(onClose).toHaveBeenCalled();
  });
});
