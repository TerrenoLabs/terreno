// instrument must load first: Sentry can only patch Express and Mongoose before they load.
import "./instrument";
import "./server";
