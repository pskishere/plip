import { createContext, memo, useContext, type ReactElement } from 'react';
import { MotionPresence } from '../common/MotionPresence';

export const FloatingPlayerContext = createContext<ReactElement | null>(null);

export const FloatingPlayerSlot = memo(function FloatingPlayerSlot() {
  const floatingPlayer = useContext(FloatingPlayerContext);
  return <MotionPresence>{floatingPlayer}</MotionPresence>;
});
