// src/services/gmail-palette.ts
// Shared Gmail Material color palette for sender/account initial avatars.
//
// These are intentionally fixed brand colors (they identify the letter, like
// Gmail does) rather than theme tokens — a given initial keeps the same color
// in every app theme. This module is the single source of truth so the sender
// avatar and the account avatar can never drift apart.

export const GMAIL_PALETTE: Record<string, string> = {
  A: '#1A73E8', // Blue
  B: '#0288D1', // Cyan
  C: '#E8710A', // Orange (exact Indeed / Candidate-se in Gmail)
  D: '#7B1FA2', // Purple
  E: '#D93025', // Red
  F: '#C2185B', // Deep Pink
  G: '#1E8E3E', // Green
  H: '#F29900', // Amber
  I: '#00897B', // Teal
  J: '#8E24AA', // Violet
  K: '#5C6BC0', // Indigo
  L: '#0288D1', // Light Blue
  M: '#F9AB00', // Yellow / Gold (exact "eu, Mail" in Gmail)
  N: '#00897B', // Teal (exact "noreply" in Gmail)
  O: '#E8710A', // Orange
  P: '#C2185B', // Pink
  Q: '#7B1FA2', // Purple
  R: '#D93025', // Red
  S: '#1A73E8', // Blue
  T: '#1E8E3E', // Green
  U: '#F29900', // Amber
  V: '#00897B', // Teal
  W: '#5C6BC0', // Indigo
  X: '#8E24AA', // Violet
  Y: '#F9AB00', // Gold
  Z: '#E8710A' // Orange
}

export const GMAIL_PALETTE_FALLBACK = '#1A73E8'

/** Background color for an avatar initial (case-insensitive, Gmail blue fallback). */
export function gmailPaletteColor(initial: string | null | undefined): string {
  const key = (initial ?? '').trim().charAt(0).toUpperCase()
  return GMAIL_PALETTE[key] ?? GMAIL_PALETTE_FALLBACK
}
