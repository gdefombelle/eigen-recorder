import type { VisitDraft } from '$lib/visits';
import { t } from '$lib/i18n/index';
import { CAPTURE_PROFILES } from './types';
import { recallThreads, rememberThreads, type ThreadOption } from './threadChoice';
import { getCurrentPosition } from './geolocation';

function emptyPosition() {
  return { done: false, address: '', error: '', lat: null as number | null, lng: null as number | null };
}

const sharedPosition = emptyPosition();

// A visit has its own location and never reads or writes the Dictaphone's last Threads.
export function captureDefaults(visit?: VisitDraft) {
  return {
    title: visit ? visit.title || t().recorder.visitTitle : '',
    participants: visit?.participants?.join('\n') ?? '',
    profile: visit ? CAPTURE_PROFILES.find(p => p.id === 'field_visit')! : CAPTURE_PROFILES[0],
    geoCache: visit ? emptyPosition() : sharedPosition,
    position: () => visit ? getCurrentPosition(0) : getCurrentPosition(),
    threads: (available: ThreadOption[]) => visit ? [] : recallThreads(available),
    remember(ids: string[]) {
      if (!visit) rememberThreads(ids);
    },
  };
}
