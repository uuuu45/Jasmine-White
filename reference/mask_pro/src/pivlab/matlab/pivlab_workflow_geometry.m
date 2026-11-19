function geometry=pivlab_workflow_geometry(filename,frame)
% Read ROI and one frame's masks together from a native PIVlab session.
if nargin<2, frame=1; end
assert(isfile(filename),'workflow:GeometryFile','找不到 ROI+Mask Session：%s',filename);
variables=whos('-file',filename); names={variables.name};
assert(all(ismember({'roirect','masks_in_frame'},names)),'workflow:GeometryFile',...
    '请选择同时包含 ROI 和 Mask 的 PIVlab Session（roirect、masks_in_frame）。');
wanted=intersect(names,{'roirect','masks_in_frame','expected_image_size'});
data=load('-mat',filename,wanted{:});
rectangle=double(data.roirect(:)');
if isempty(rectangle)
    enabled=false; start=[1 1]; endpoint=[];
else
    validateattributes(rectangle,{'numeric'},{'size',[1 4],'integer','finite','positive'});
    enabled=true; start=rectangle(1:2); endpoint=start+rectangle(3:4);
end
validateattributes(frame,{'numeric'},{'scalar','integer','finite','positive'});
if isempty(data.masks_in_frame), data.masks_in_frame=cell(0); end
assert(iscell(data.masks_in_frame),'workflow:GeometryFile','Session 的 Mask 格式不正确。');
if isempty(data.masks_in_frame)
    positions=cell(0,5);
else
    assert(frame<=numel(data.masks_in_frame),'workflow:GeometryFrame','Session 中没有第 %d 个图像对的 Mask。',frame);
    positions=data.masks_in_frame{frame};
    if isempty(positions), positions=cell(0,5); end
    assert(iscell(positions) && size(positions,2)==5,'workflow:GeometryFile','不支持的 Session Mask 格式。');
end
[positions,notes]=pivlab_workflow_normalize_masks(positions,filename);
sizeOfSource=[];
if isfield(data,'expected_image_size') && numel(data.expected_image_size)>=2
    sizeOfSource=double(data.expected_image_size(1:2)); sizeOfSource=sizeOfSource(:)';
end
geometry=struct('file',filename,'enabled',enabled,'start',start,'end',endpoint,...
    'roirect',rectangle,'maskPositions',{positions},'imageSize',sizeOfSource,'sourceFrame',frame,'warnings',{notes});
end
