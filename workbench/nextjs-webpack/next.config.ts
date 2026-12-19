import type { NextConfig } from 'next';
import { withWorkflow } from 'workflow/next';

const nextConfig: NextConfig = {
  /* config options here */
  // for easier debugging
  experimental: {
    serverMinification: false,
  },
  serverExternalPackages: ['@node-rs/xxhash'],
  outputFileTracingIncludes: {
    '/.well-known/workflow/v1/flow': ['./.workflow-core/**'],
  },
};

export default withWorkflow(nextConfig);
