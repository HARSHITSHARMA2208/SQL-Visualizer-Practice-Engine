'use strict';

const app = require('./api/index.js');

const PORT = process.env.PORT || 8000;
app.listen(PORT, () => {
  console.log(`API running on http://localhost:${PORT}`);
});
