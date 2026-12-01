import { startSourcePreview } from "./rendering/player.js";
import { startWishFlow } from "./app/wish-flow.js";
const playbackReady = startSourcePreview();
startWishFlow(playbackReady);
