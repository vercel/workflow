import { streamsConformance } from '../../world/src/test-support/streams-conformance.js';
import { createSimStreamer } from './streams.js';

// The simulation's streamer stands in for a real World's, so it keeps the
// same contract.
streamsConformance({
  name: 'world-sim',
  streams: () => createSimStreamer().streams,
});
