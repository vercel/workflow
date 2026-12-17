import { ErrorBoundary as ErrorBoundaryComponent } from '@workflow/web-shared';
import { useNavigate } from 'react-router';
import { RunsTable } from '~/components/runs-table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '~/components/ui/tabs';
import { WorkflowsList } from '~/components/workflows-list';
import { useOptimisticSearchParams } from '~/lib/url-state';
import { useServerConfig } from '~/lib/world-config-context';

export default function Home() {
  const navigate = useNavigate();
  const { serverConfig } = useServerConfig();
  const [searchParams, updateSearchParams] = useOptimisticSearchParams();

  // The project-wide Hooks tab is gone (a run's hooks show in its trace), so an
  // old `?tab=hooks` link lands on Runs.
  const requestedTab = searchParams.get('tab');
  const tab =
    requestedTab === 'workflows' || requestedTab === 'runs'
      ? requestedTab
      : 'runs';

  const setTab = (value: string) => {
    updateSearchParams({ tab: value }, { replace: true });
  };

  // Only show workflows tab for local backend
  const isLocalBackend =
    serverConfig.backendId === 'local' ||
    serverConfig.backendId === '@workflow/world-local';

  const handleRunClick = (runId: string, streamId?: string) => {
    if (!streamId) {
      navigate(`/run/${runId}`);
    } else {
      navigate(`/run/${runId}/streams/${streamId}`);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4">
      <Tabs value={tab} onValueChange={setTab} className="w-full">
        <TabsList className="mb-4">
          <TabsTrigger value="runs">Runs</TabsTrigger>
          {isLocalBackend && (
            <TabsTrigger value="workflows">Workflows</TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="runs">
          <ErrorBoundaryComponent title="Failed to load workflow runs">
            <RunsTable onRunClick={handleRunClick} />
          </ErrorBoundaryComponent>
        </TabsContent>
        {isLocalBackend && (
          <TabsContent value="workflows">
            <ErrorBoundaryComponent title="Failed to load workflow graph data">
              <WorkflowsList />
            </ErrorBoundaryComponent>
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
