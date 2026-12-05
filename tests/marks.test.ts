import { describe, expect, it } from 'vitest';
import { clampMark, markGeometry } from '../src/lib/marks';

describe('метки входа и выхода', () => {
  it('держит метку внутри исходника', () => {
    expect(clampMark(-2, 12)).toBe(0);
    expect(clampMark(4.25, 12)).toBeCloseTo(4.25);
    expect(clampMark(40, 12)).toBe(12);
    expect(clampMark(Number.NaN, 12)).toBeNull();
    expect(clampMark(1, 0)).toBeNull();
  });

  it('рисует полосу между входом и выходом, даже если их поставили наоборот', () => {
    expect(markGeometry(2, 5, 10)).toEqual({
      inRatio: 0.2,
      outRatio: 0.5,
      spanLeft: 0.2,
      spanWidth: 0.3,
    });
    expect(markGeometry(5, 2, 10)).toMatchObject({ spanLeft: 0.2, spanWidth: 0.3 });
  });

  it('без пары меток полосу не рисует', () => {
    expect(markGeometry(null, 4, 10)).toMatchObject({ inRatio: null, spanLeft: null, spanWidth: null });
    expect(markGeometry(3, 3, 10)).toMatchObject({ spanLeft: null, spanWidth: null });
    expect(markGeometry(1, 2, 0)).toEqual({
      inRatio: null,
      outRatio: null,
      spanLeft: null,
      spanWidth: null,
    });
  });
});
