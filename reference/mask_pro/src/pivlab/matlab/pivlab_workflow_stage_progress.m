function text=pivlab_workflow_stage_progress(cfg,number)
plan=pivlab_workflow_stage_plan(cfg);
position=find(plan.ids<=number,1,'last');
if isempty(position), position=0; end
text=sprintf('%d/%d',position,plan.count);
end
