const fs = require('fs');
const { closeAll } = require('../lib/store');

// Removes a temp folder after closing every open database in it (Windows refuses to delete open files).
const rmDir = d => { closeAll(); fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };

module.exports = { rmDir };
