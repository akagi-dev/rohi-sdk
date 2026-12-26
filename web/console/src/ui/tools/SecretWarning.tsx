import { useServices } from "../../app/services";
import { Notice } from "../components";

/**
 * Shown next to every operation that carries a secret. The page is served over HTTPS, the radio link is not protected:
 * the current firmware has no BLE pairing and no encryption. The device, not this page, decides what is allowed.
 */
export function SecretWarning({ what }: { /** What is about to be sent: "This password", "The arguments of this action". */ what: string }) {
  const { session } = useServices();
  if (session.connector.secure) return null;
  return (
    <Notice tone="warn" title={`Unsecured ${session.connector.transport}`}>
      {what} will be sent over a link without pairing or encryption: anyone in radio range can read it. It is never shown again, kept in
      history or stored by the Console.
    </Notice>
  );
}
