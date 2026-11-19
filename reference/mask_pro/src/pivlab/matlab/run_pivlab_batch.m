function batch=run_pivlab_batch(jobs,progressFcn,continueOnError)
% Compatible queue entry; every queue is now a durable project.
if nargin<2, progressFcn=[]; end
if nargin<3, continueOnError=true; end
project=pivlab_workflow_project('create',jobs,continueOnError);
batch=run_pivlab_project(project,progressFcn);
end
