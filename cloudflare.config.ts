export default {
  worker: {
    name: "ask-ai-mcp",
    entrypoint: "./build/worker/index.mjs",
    // Incoming request.signal is enabled by default since 2026-11-17.
    compatibilityDate: "2026-12-17",
    observability: {
      enabled: true,
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
  },
};
