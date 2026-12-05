import { lastKeyAtOrBefore } from './plan';

const SEEK_EPS = 1e-4;

export type IssuedSeek =
  | { method: 'fastSeek'; time: number }
  | { method: 'keyframe'; time: number }
  | { method: 'exact'; time: number };

export interface ScrubState {
  dragging: boolean;
  /** Seek уже отдан элементу и ещё не подтверждён. В полёте не больше одного. */
  inFlight: IssuedSeek | null;
  /** Последняя цель, которую нельзя отдать, пока предыдущая в полёте. */
  pending: IssuedSeek | null;
  /** Последний отданный дешёвый seek. Повтор той же цели во время жеста не шлётся. */
  landed: IssuedSeek | null;
  resumePlayback: boolean;
}

export interface ScrubStep {
  state: ScrubState;
  pause: boolean;
  seek: IssuedSeek | null;
  play: boolean;
}

export function idleScrub(): ScrubState {
  return {
    dragging: false,
    inFlight: null,
    pending: null,
    landed: null,
    resumePlayback: false,
  };
}

function hold(state: ScrubState): ScrubStep {
  return { state, pause: false, seek: null, play: false };
}

function sameSeek(a: IssuedSeek, b: IssuedSeek): boolean {
  return a.method === b.method && Math.abs(a.time - b.time) <= SEEK_EPS;
}

/**
 * Пока палец едет: `fastSeek`, если он есть у элемента.
 * Иначе — ближайший предыдущий keyframe, это дешёвый путь без прохода GOP.
 * Точный кадр сюда не входит.
 */
export function dragSeek(
  time: number,
  fastSeekAvailable: boolean,
  keyframeTimes: readonly number[] | null,
): IssuedSeek | null {
  if (!Number.isFinite(time)) return null;
  if (fastSeekAvailable) return { method: 'fastSeek', time };
  if (!keyframeTimes || keyframeTimes.length === 0) return null;
  const key = lastKeyAtOrBefore(keyframeTimes, time);
  if (key == null) return null;
  return { method: 'keyframe', time: key };
}

function issue(state: ScrubState, next: IssuedSeek): ScrubStep {
  if (state.inFlight) {
    if (sameSeek(state.inFlight, next) || (state.pending != null && sameSeek(state.pending, next))) {
      return hold(state);
    }
    return { state: { ...state, pending: next }, pause: false, seek: null, play: false };
  }
  if (next.method !== 'exact' && state.landed != null && sameSeek(state.landed, next)) {
    return hold(state);
  }
  const inFlight = next;
  return {
    state: { ...state, inFlight, pending: null, landed: inFlight },
    pause: false,
    seek: inFlight,
    play: false,
  };
}

/** Ставит воспроизведение на паузу, чтобы длинный GOP не уехал вперёд между превью. */
export function beginScrub(state: ScrubState, playing: boolean): ScrubStep {
  return {
    state: {
      ...state,
      dragging: true,
      resumePlayback: playing || state.resumePlayback,
    },
    pause: playing,
    seek: null,
    play: false,
  };
}

export function moveScrub(
  state: ScrubState,
  time: number,
  fastSeekAvailable: boolean,
  keyframeTimes: readonly number[] | null,
): ScrubStep {
  if (!state.dragging) return hold(state);
  const next = dragSeek(time, fastSeekAvailable, keyframeTimes);
  if (!next) return hold(state);
  return issue(state, next);
}

/** На отпускании — один точный `currentTime`. Если seek ещё в полёте, он ждёт своей очереди. */
export function endScrub(state: ScrubState, time: number): ScrubStep {
  const stopped: ScrubState = { ...state, dragging: false };
  if (!Number.isFinite(time)) return hold(stopped);
  return issue(stopped, { method: 'exact', time });
}

/** Вызывать, когда элемент подтвердил seek. Отдаёт следующую цель или продолжает воспроизведение. */
export function settleScrub(state: ScrubState): ScrubStep {
  const cleared: ScrubState = { ...state, inFlight: null };
  if (cleared.pending) {
    const pending = cleared.pending;
    return issue({ ...cleared, pending: null }, pending);
  }
  if (!cleared.dragging && cleared.resumePlayback) {
    return {
      state: { ...cleared, resumePlayback: false },
      pause: false,
      seek: null,
      play: true,
    };
  }
  return hold(cleared);
}
