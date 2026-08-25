import { createControlPlaneHttpFixtures } from "./control-plane-client.mjs";
import { createV1ControlPlaneFixture } from "./v1-control-plane.mjs";
import { createV1LifecycleFixture } from "./v1-lifecycle.mjs";
import { createV1TicketFixture } from "./v1-ticket.mjs";

export function createV1GatewayFixtures(config) {
  const tickets = createV1TicketFixture({
    assignmentId: "assignment-local-demo",
    ...(typeof config.authorizeUser === "function"
      ? { authorize: config.authorizeUser }
      : {}),
    bearerToken: config.userToken,
    ...(typeof config.issueWebSocketTicket === "function"
      ? { issueWebSocketTicket: config.issueWebSocketTicket }
      : {}),
    policyVersion: 1,
  });
  const controlPlane = config.controlPlaneUrl
    ? createControlPlaneHttpFixtures({
        adminSubject: config.adminSubject,
        adminToken: config.adminToken,
        controlPlaneToken: config.controlPlaneToken,
        controlPlaneUrl: config.controlPlaneUrl,
        userSubject: config.userSubject,
        userToken: config.userToken,
      })
    : createV1ControlPlaneFixture({
        adminSubject: "manager-local",
        adminToken: config.adminToken,
        assignmentId: "assignment-local-demo",
        assignmentVersion: 1,
        userSubject: "intern-local",
        userToken: config.userToken,
      });
  const lifecycle = config.controlPlaneUrl
    ? null
    : createV1LifecycleFixture({
        assignmentId: "assignment-lifecycle-demo",
        bearerToken: config.userToken,
        oidcSubject: "intern-lifecycle",
      });
  return Object.freeze({
    async handle(request, response, url) {
      if (await tickets.handle(request, response, url)) return true;
      if (lifecycle && (await lifecycle.handle(request, response, url))) {
        return true;
      }
      return controlPlane.handle(request, response, url);
    },
    ...(typeof controlPlane.persistMergeRequest === "function"
      ? {
          persistMergeRequest(input) {
            return controlPlane.persistMergeRequest(input);
          },
        }
      : {}),
    ...(typeof controlPlane.persistAgentEnvironmentIssue === "function"
      ? {
          persistAgentEnvironmentIssue(input) {
            return controlPlane.persistAgentEnvironmentIssue(input);
          },
        }
      : {}),
  });
}
