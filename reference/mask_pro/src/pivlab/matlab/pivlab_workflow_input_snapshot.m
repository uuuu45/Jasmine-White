function snapshot=pivlab_workflow_input_snapshot(prepared)
snapshot=struct('paths',{prepared.imagePaths},'bytes',zeros(numel(prepared.imagePaths),1),...
    'modified',zeros(numel(prepared.imagePaths),1),'maskPath',prepared.config.maskPath,...
    'maskBytes',0,'maskModified',0);
for k=1:numel(prepared.imagePaths)
    entry=dir(prepared.imagePaths{k});
    snapshot.bytes(k)=entry.bytes; snapshot.modified(k)=entry.datenum;
end
if ~isempty(snapshot.maskPath)
    entry=dir(snapshot.maskPath);
    snapshot.maskBytes=entry.bytes; snapshot.maskModified=entry.datenum;
end
if isfield(prepared.config,'roiPath') && ~isempty(prepared.config.roiPath) && isempty(prepared.config.roiMaskSession)
    entry=dir(prepared.config.roiPath);
    snapshot.roiPath=prepared.config.roiPath;
    snapshot.roiBytes=entry.bytes;
    snapshot.roiModified=entry.datenum;
end
end
