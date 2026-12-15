import { describe, expect, it } from 'vitest';
import {
  findWorkflowCoreCopyVersions,
  workflowCoreCopyMarker,
} from './copy-marker.js';
import { version, WORKFLOW_CORE_COPY_MARKER } from './version.js';

describe('@workflow/core copy marker', () => {
  it('is generated for this release', () => {
    expect(WORKFLOW_CORE_COPY_MARKER).toBe(workflowCoreCopyMarker(version));
    expect(findWorkflowCoreCopyVersions(WORKFLOW_CORE_COPY_MARKER)).toEqual([
      version,
    ]);
  });

  it('finds every distinct version in minified output, sorted', () => {
    const bundle = [
      `var a="${workflowCoreCopyMarker('5.8.0')}";`,
      `const b='${workflowCoreCopyMarker('5.7.0')}',c=\`${workflowCoreCopyMarker('5.8.0')}\`;`,
      `x(${JSON.stringify(workflowCoreCopyMarker('6.0.0-beta.3'))})`,
    ].join('');
    expect(findWorkflowCoreCopyVersions(bundle)).toEqual([
      '5.7.0',
      '5.8.0',
      '6.0.0-beta.3',
    ]);
    expect(
      findWorkflowCoreCopyVersions(new TextEncoder().encode(bundle))
    ).toEqual(['5.7.0', '5.8.0', '6.0.0-beta.3']);
  });

  it('ignores text without a complete marker', () => {
    expect(findWorkflowCoreCopyVersions('no marker here')).toEqual([]);
    expect(
      findWorkflowCoreCopyVersions("const p = '__WORKFLOW_CORE_COPY__@';")
    ).toEqual([]);
  });
});
