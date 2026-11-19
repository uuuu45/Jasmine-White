function [positions,notes]=pivlab_workflow_normalize_masks(positions,filename)
% Ignore unfinished, zero-area drawing records, preserving valid coordinates.
if nargin<2, filename='Mask'; end
if isempty(positions), positions=cell(0,5); notes={}; return; end
assert(iscell(positions) && size(positions,2)==5,'workflow:MaskFormat',...
    'Mask 文件不是原生的五列遮罩表：%s',filename);
types={'ROI_object_freehand','ROI_object_polygon','ROI_object_external',...
    'ROI_object_rectangle','ROI_object_circle'};
notes={}; keep=true(size(positions,1),1);
for row=1:size(positions,1)
    type=positions{row,1}; value=positions{row,2};
    if isstring(type) && isscalar(type), type=char(type); positions{row,1}=type; end
    assert(ischar(type) && ismember(type,types),'workflow:MaskFormat',...
        '第 %d 条 Mask 类型不支持：%s',row,filename);
    reason='';
    if isempty(value)
        reason='没有顶点';
    else
        validateattributes(value,{'numeric'},{'finite','real'},'',sprintf('Mask %d coordinates',row));
        if strcmp(type,'ROI_object_rectangle')
            assert(numel(value)==4 && all(value(3:4)>=0),'workflow:MaskFormat',...
                '第 %d 条矩形 Mask 的位置或尺寸无效：%s',row,filename);
            if any(value(3:4)==0), reason='矩形面积为零'; end
        elseif strcmp(type,'ROI_object_circle')
            assert(numel(value)==3 && value(3)>=0,'workflow:MaskFormat',...
                '第 %d 条圆形 Mask 的圆心或半径无效：%s',row,filename);
            if value(3)==0, reason='圆形半径为零'; end
        else
            assert(ismatrix(value) && size(value,2)==2,'workflow:MaskFormat',...
                '第 %d 条多边形 Mask 需要 N×2 顶点坐标，实际为 %s：%s',row,mat2str(size(value)),filename);
            distinct=size(unique(value,'rows'),1);
            if distinct<3, reason=sprintf('只有 %d 个有效顶点，不能形成面积',distinct); end
        end
    end
    if ~isempty(reason)
        keep(row)=false;
        notes{end+1}=sprintf('已忽略第 %d 条无面积 Mask：%s。',row,reason); %#ok<AGROW>
        continue;
    end
    validateattributes(positions{row,3},{'numeric'},{'size',[1 3],'finite','>=',0,'<=',1});
    for column=4:5
        if isstring(positions{row,column}) && isscalar(positions{row,column})
            positions{row,column}=char(positions{row,column});
        end
        assert(ischar(positions{row,column}),'workflow:MaskFormat',...
            '第 %d 条 Mask 的标签格式无效：%s',row,filename);
    end
end
positions=positions(keep,:);
assert(~isempty(positions),'workflow:MaskEmptyAfterCleanup',...
    '该帧的 Mask 只有未完成或无面积的绘制记录，没有有效遮罩。请在 PIVlab 完成多边形后重新保存：%s',filename);
end
