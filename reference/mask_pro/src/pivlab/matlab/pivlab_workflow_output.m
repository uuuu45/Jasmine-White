function outputRoot=pivlab_workflow_output(imageDir,stage)
% Shared two-digit directory contract; preserve existing legacy session paths.
if nargin<2, stage='pivlab'; end
imageDir=char(string(imageDir));
assert(~isempty(strtrim(imageDir)),'workflow:Images','请选择图像目录。');
[ok,attributes]=fileattrib(imageDir);
if ok, imageDir=attributes.Name; end
imageDir=regexprep(imageDir,'[\\/]+$','');
experiment=fileparts(imageDir);
assert(~isempty(experiment),'workflow:Output','图像目录需要位于实验文件夹中。');
here=fileparts(mfilename('fullpath'));
layout=jsondecode(fileread(fullfile(fileparts(fileparts(here)),'config','directory_layout.json')));
entry=layout.(stage);
names=[{char(entry.name)} reshape(cellstr(string(entry.aliases)),1,[])];
found={};
for k=1:numel(names)
    candidate=fullfile(experiment,names{k});
    if isfolder(candidate) || isfile(candidate), found{end+1}=candidate; end %#ok<AGROW>
end
assert(numel(found)<=1,'workflow:DirectoryConflict','同一阶段存在新旧目录，请先确认数据归属。');
if isempty(found), outputRoot=fullfile(experiment,entry.name); else, outputRoot=found{1}; end
end
