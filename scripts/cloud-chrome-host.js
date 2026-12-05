#!/usr/bin/env node
'use strict';

// The cloud browser's host process (scripts/lib/cloud-chrome.js). Started on
// demand by the cloud_browser capability; closes itself after 20 idle minutes.

const path = require('node:path');
const { runHost } = require('./lib/cloud-chrome.js');

const dataDir = process.env.SECONDBRAIN_DATA_DIR || path.resolve(__dirname, '..', 'data');

runHost({ dataDir }).then(
  ({ info }) => console.log(`[cloud-chrome] ${new Date().toISOString()} host ${info.pid} on 127.0.0.1:${info.port} (code ${info.version})`),
  (error) => {
    console.error(`[cloud-chrome] ${new Date().toISOString()} could not start: ${error?.stack || error}`);
    process.exit(1);
  },
);
