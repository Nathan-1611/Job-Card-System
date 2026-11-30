#!/bin/sh
# Moves all test data (floor log, part history, uploads, backups) into _old-data so the next test starts empty. Stop the server first.
cd "$(dirname "$0")" && node tools/clean-test-data.js
