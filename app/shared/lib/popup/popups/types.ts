import type { ReactNode } from 'react';
import type { PopupIcon } from '../icons';
import type { PopupTextSegment } from '../format';
import type { ServiceFailure } from '@/shared/lib/errors';

export type BaseOverrides = {
  durationMs?: number;
};

export type TextOverrides = BaseOverrides & {
  text?: string | ReactNode | PopupTextSegment[];
  failure?: ServiceFailure;
};

export type PopupOverrides = TextOverrides & {
  icon?: PopupIcon;
};
