import {
  createContext,
  createElement,
  useContext,
  type ReactElement,
  type ReactNode
} from "react";

export interface WorkspaceFilePreviewPolicy {
  allowActiveHtml: boolean;
}

const defaultWorkspaceFilePreviewPolicy: WorkspaceFilePreviewPolicy = {
  allowActiveHtml: false
};

const WorkspaceFilePreviewPolicyContext =
  createContext<WorkspaceFilePreviewPolicy>(defaultWorkspaceFilePreviewPolicy);

export function WorkspaceFilePreviewPolicyProvider({
  allowActiveHtml,
  children
}: WorkspaceFilePreviewPolicy & { children?: ReactNode }): ReactElement {
  return createElement(
    WorkspaceFilePreviewPolicyContext.Provider,
    { value: { allowActiveHtml } },
    children
  );
}

export function useWorkspaceFilePreviewPolicy(): WorkspaceFilePreviewPolicy {
  return useContext(WorkspaceFilePreviewPolicyContext);
}
