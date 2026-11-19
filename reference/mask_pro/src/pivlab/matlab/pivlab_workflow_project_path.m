function filename=pivlab_workflow_project_path(filename,completed)
% Completion is a filename marker; the base is stable for locks and old links.
[directory,name,extension]=fileparts(char(filename));
name=regexprep(name,'_已完成$','');
if completed, name=[name '_已完成']; end
filename=fullfile(directory,[name extension]);
end
