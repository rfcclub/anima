// Neutral entry point for the memory service bearer token, so product code
// does not import the service module by its own name.
export { rotateBearerToken, BEARER_TOKEN_ENV } from "./http-memory";
