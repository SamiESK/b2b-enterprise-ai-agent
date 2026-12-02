'use strict';


module.exports = {
  ...require('./db/users'),
  ...require('./db/conversations'),
  ...require('./db/messages'),
  ...require('./db/settings'),
};
