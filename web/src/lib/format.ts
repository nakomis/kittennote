import { createElement, type ReactNode } from 'react';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

/** "14:05" for today, otherwise "3 Mar 2026". */
export function formatListDate(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toDateString() === now.toDateString() ? timeFormat.format(d) : dateFormat.format(d);
}

/** Turns the search API's «match» markers into <mark> elements without touching innerHTML. */
export function renderHighlight(text: string): ReactNode[] {
  const parts = text.split(/«([^»]*)»/);
  return parts.map((part, i) =>
    i % 2 === 1 ? createElement('mark', { key: i }, part) : createElement('span', { key: i }, part),
  );
}

/** "Untitled" for blank titles. */
export function displayTitle(title: string): string {
  return title.trim() === '' ? 'Untitled' : title;
}
