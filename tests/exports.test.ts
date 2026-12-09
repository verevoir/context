import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import * as workflows from '../src/workflows/index.js';

describe('where the workflow cache is imported from', () => {
  it('the root module does not export wrapWorkflowWithCache', () => {
    expect('wrapWorkflowWithCache' in root).toBe(false);
  });

  it('@verevoir/context/workflows exports wrapWorkflowWithCache as a function', () => {
    expect(typeof workflows.wrapWorkflowWithCache).toBe('function');
  });
});
