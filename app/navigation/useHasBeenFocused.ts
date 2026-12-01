import { useState } from 'react';
import { useIsFocused } from 'expo-router';

/**
 * Whether this screen has been focused yet, and stays true after. Native tabs
 * mount every tab at launch; work only a visited tab needs waits for the visit.
 */
export function useHasBeenFocused(): boolean {
  const focused = useIsFocused();
  const [seen, setSeen] = useState(focused);
  if (focused && !seen) setSeen(true);
  return seen;
}
