import { describe, expect, it } from 'vitest';
import {
  beginScrub,
  endScrub,
  idleScrub,
  moveScrub,
  settleScrub,
  type ScrubState,
} from '../src/lib/scrub';

const keys = [0, 2, 4, 6, 8];

function drag(playing = false): ScrubState {
  return beginScrub(idleScrub(), playing).state;
}

describe('scrub seek', () => {
  it('на движении зовёт fastSeek и не держит второй seek в полёте', () => {
    let state = drag(true);
    expect(beginScrub(idleScrub(), true).pause).toBe(true);

    const first = moveScrub(state, 3.4, true, keys);
    expect(first.seek).toEqual({ method: 'fastSeek', time: 3.4 });
    expect(first.state.inFlight).toEqual(first.seek);
    state = first.state;

    const queued = moveScrub(state, 5.1, true, keys);
    expect(queued.seek).toBeNull();
    expect(queued.state.inFlight).toEqual(first.seek);
    state = queued.state;

    const replaced = moveScrub(state, 7.25, true, keys);
    expect(replaced.seek).toBeNull();
    expect(replaced.state.pending).toEqual({ method: 'fastSeek', time: 7.25 });
    expect(replaced.state.inFlight).toEqual(first.seek);

    const next = settleScrub(replaced.state);
    expect(next.seek).toEqual({ method: 'fastSeek', time: 7.25 });
    expect(next.play).toBe(false);
    expect(next.state.inFlight).toEqual(next.seek);
    expect(next.state.pending).toBeNull();
  });

  it('без fastSeek перематывает на предыдущий keyframe и не повторяет тот же кадр', () => {
    let state = drag();
    const first = moveScrub(state, 5.5, false, keys);
    expect(first.seek).toEqual({ method: 'keyframe', time: 4 });
    state = first.state;

    const sameGop = moveScrub(state, 5.9, false, keys);
    expect(sameGop.seek).toBeNull();
    expect(sameGop.state.pending).toBeNull();
    state = settleScrub(sameGop.state).state;

    const stillSame = moveScrub(state, 5.2, false, keys);
    expect(stillSame.seek).toBeNull();

    const nextGop = moveScrub(state, 6.1, false, keys);
    expect(nextGop.seek).toEqual({ method: 'keyframe', time: 6 });
  });

  it('без fastSeek и без keyframe на движении ничего не шлёт', () => {
    const step = moveScrub(drag(), 4.2, false, null);
    expect(step.seek).toBeNull();
    expect(step.state.inFlight).toBeNull();
  });

  it('на отпускании ставит точный currentTime один раз и доигрывает паузу', () => {
    let state = drag(true);
    state = moveScrub(state, 3.4, true, keys).state;
    state = moveScrub(state, 5.5, true, keys).state;

    const released = endScrub(state, 5.75);
    expect(released.seek).toBeNull();
    expect(released.state.dragging).toBe(false);
    expect(released.state.pending).toEqual({ method: 'exact', time: 5.75 });
    expect(released.play).toBe(false);

    const exact = settleScrub(released.state);
    expect(exact.seek).toEqual({ method: 'exact', time: 5.75 });
    expect(exact.play).toBe(false);
    expect(exact.state.inFlight?.method).toBe('exact');

    const resume = settleScrub(exact.state);
    expect(resume.seek).toBeNull();
    expect(resume.play).toBe(true);
    expect(resume.state.inFlight).toBeNull();
    expect(resume.state.resumePlayback).toBe(false);
  });

  it('клик без движения — один точный seek и пауза, если уже стояли', () => {
    const started = beginScrub(idleScrub(), false);
    expect(started.pause).toBe(false);
    const released = endScrub(started.state, 2);
    expect(released.seek).toEqual({ method: 'exact', time: 2 });
    const done = settleScrub(released.state);
    expect(done.play).toBe(false);
    expect(done.seek).toBeNull();
  });

  it('пока жест не начат, движение playhead не перематывает', () => {
    const step = moveScrub(idleScrub(), 1, true, keys);
    expect(step.seek).toBeNull();
    expect(step.state).toEqual(idleScrub());
  });
});
