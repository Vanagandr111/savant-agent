import { EMOJI_FALLBACK, THAI_SANS_FALLBACK } from './font-stacks'
import type { DesktopTheme } from './types'

// Portal /ds primitives and Figma Brand rev, adapted to readable desktop pairs.
// Dark mode's primary is the lighter blue that reads as text on the navy canvas.
export const portalTheme: DesktopTheme = {
  name: 'portal',
  label: 'Savant Portal',
  description: 'Portal typography and the new Savant desktop surfaces',
  colors: {
    background: '#f2f2f2',
    foreground: '#171719',
    card: '#fafafa',
    cardForeground: '#171719',
    muted: '#e8e8e8',
    mutedForeground: '#62626b',
    popover: '#fafafa',
    popoverForeground: '#171719',
    primary: '#0000f2',
    primaryForeground: '#f2f2f2',
    secondary: '#e5e5e5',
    secondaryForeground: '#303037',
    accent: '#e8e8e8',
    accentForeground: '#171719',
    border: '#d8d8d8',
    input: '#c5c5c5',
    ring: '#0000f2',
    destructive: '#b3293d',
    destructiveForeground: '#ffffff',
    sidebarBackground: '#eeeeee',
    sidebarBorder: '#d8d8d8',
    userBubble: '#e5e5e5',
    userBubbleBorder: '#d8d8d8'
  },
  darkColors: {
    background: '#080808',
    foreground: '#f7f7f7',
    card: '#121212',
    cardForeground: '#f7f7f7',
    muted: '#171717',
    mutedForeground: '#a1a1a1',
    popover: '#0e0e0e',
    popoverForeground: '#f7f7f7',
    primary: '#a8841c',
    primaryForeground: '#0a0a0a',
    secondary: '#1a1a1a',
    secondaryForeground: '#f7f7f7',
    accent: '#1f1f1f',
    accentForeground: '#f7f7f7',
    border: '#262626',
    input: '#333333',
    ring: '#a8841c',
    destructive: '#e07a7a',
    destructiveForeground: '#0a0a0a',
    sidebarBackground: '#0b0b0b',
    sidebarBorder: '#1f1f1f',
    userBubble: '#161616',
    userBubbleBorder: '#262626'
  },
  typography: {
    fontSans: `"Mona Sans", ${THAI_SANS_FALLBACK}, system-ui, sans-serif, ${EMOJI_FALLBACK}`,
    fontUrl: '',
    lineHeight: '1.5',
    letterSpacing: '0'
  },
  // Palette surfaces only; brand marks and the flat-overlay look belong to the redesigned shell
  // (app/redesign/tokens/color.css), so they follow the shell rather than this skin.
  // `--portal-skin-window` is the redesigned shell's window canvas (rails and band): dark is the pages'
  // and Variation 1's navy #0a0a1a (895/856, 147:7470), light Brand rev's #ededed. The panels are
  // derived from it and from the background above (#07071a, the stage). Nothing outside the
  // redesign reads it.
  customCSS: `
    :root {
      --ui-bg-chrome: var(--theme-background-seed);
      --ui-bg-elevated: var(--theme-elevated-seed);
      --portal-skin-window: #ededed;
    }
    :root.dark {
      --portal-skin-window: #080808;
    }
  `
}
