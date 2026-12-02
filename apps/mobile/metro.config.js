const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// Configure Metro to be more conservative with optimizations
config.transformer = {
  ...config.transformer,
  minifierConfig: {
    ...config.transformer.minifierConfig,
    // Disable aggressive optimizations that might trigger V8 bugs
    mangle: false,
    compress: {
      ...config.transformer.minifierConfig?.compress,
      // Disable optimizations that might cause V8 crashes
      collapse_vars: false,
      reduce_vars: false,
      sequences: false,
      dead_code: false,
      drop_debugger: false,
      conditionals: false,
      evaluate: false,
      booleans: false,
      loops: false,
      unused: false,
      hoist_funs: false,
      keep_fargs: true,
      hoist_vars: false,
      if_return: false,
      join_vars: false,
      side_effects: false
    }
  }
};

// Reduce memory pressure
config.maxWorkers = 2;
config.resetCache = true;

module.exports = config;