'use client';

import { Mermaid } from '@vercel/geistdocs/components/mermaid';
import { ZoomIn, ZoomOut } from 'lucide-react';
import { useState } from 'react';

export function CoreDiagram({ chart }: { chart: string }) {
  const [zoom, setZoom] = useState(false);
  const Icon = zoom ? ZoomOut : ZoomIn;
  return (
    <figure className="@container my-6 rounded-lg border border-gray-400 bg-background-100">
      <div className="overflow-x-auto p-2 @sm:p-4 [&_svg]:mx-auto">
        <div className={zoom ? 'min-w-[680px]' : undefined}>
          <Mermaid chart={chart} />
        </div>
      </div>
      <figcaption className="flex justify-end border-gray-300 border-t @min-[680px]:hidden">
        <button
          type="button"
          className="flex items-center gap-2 px-4 py-3 text-gray-900 text-sm hover:text-gray-1000"
          onClick={() => setZoom(!zoom)}
        >
          <Icon aria-hidden size={16} />
          {zoom ? 'Fit to width' : 'Zoom in'}
        </button>
      </figcaption>
    </figure>
  );
}
