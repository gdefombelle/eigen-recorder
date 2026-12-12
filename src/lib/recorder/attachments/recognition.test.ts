import { describe, expect, it } from 'vitest';
import { getRecognition, parseRecognition, setRecognition } from './recognition';

describe('attachment recognition preference', () => {
  it('defaults to auto and rejects unknown values', () => {
    expect(parseRecognition(null)).toBe('auto');
    expect(parseRecognition('omr')).toBe('auto');
    expect(parseRecognition('hwr')).toBe('hwr');
  });

  it('remembers the choice', () => {
    setRecognition('ocr');
    expect(getRecognition()).toBe('ocr');
    setRecognition('auto');
  });
});
