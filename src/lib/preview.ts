import { keepContaining, mapSourceToTimeline, nextKeepAfter, timelineDuration, type Timeline } from './edl';

export interface PlaybackDecision {
  /** Если не null, элемент video нужно перемотать на это время исходника. */
  seekTo: number | null;
  timelineTime: number | null;
  ended: boolean;
}

/**
 * Решает, что делать с текущим кадром исходника при проигрывании таймлайна.
 * Дырка пропускается перемоткой. Сам файл не читается этой функцией.
 */
export function decidePlayback(
  timeline: Timeline,
  sourceTime: number,
  epsilon = 0.04,
): PlaybackDecision {
  const mapped = mapSourceToTimeline(timeline, sourceTime);
  if (mapped != null) {
    const keep = keepContaining(timeline, sourceTime);
    if (!keep) return { seekTo: null, timelineTime: mapped, ended: false };
    if (sourceTime < keep.sourceOut - epsilon) {
      return { seekTo: null, timelineTime: mapped, ended: false };
    }
    const following = nextKeepAfter(timeline, keep.sourceOut);
    if (!following) {
      return { seekTo: null, timelineTime: timelineDuration(timeline), ended: true };
    }
    return {
      seekTo: following.sourceIn,
      timelineTime: mapSourceToTimeline(timeline, following.sourceIn),
      ended: false,
    };
  }

  const next = nextKeepAfter(timeline, sourceTime);
  if (!next) return { seekTo: null, timelineTime: null, ended: true };
  return {
    seekTo: next.sourceIn,
    timelineTime: mapSourceToTimeline(timeline, next.sourceIn),
    ended: false,
  };
}
