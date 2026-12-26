import { useEffect } from "preact/hooks";
import type { Resource, ResourceState } from "../../core/session/resource";

/**
 * What the device last reported for `resource`, kept current while the component is shown: it is read when the
 * component appears and again whenever something invalidates it (a write from this screen or from the terminal).
 */
export function useResource<T>(resource: Resource<T>): ResourceState<T> {
  useEffect(() => resource.watch(), [resource]);
  return resource.state.value;
}
