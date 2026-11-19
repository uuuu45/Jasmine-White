function [value,source]=pivlab_workflow_load_state(filename,name)
% A torn primary must not prevent recovery from the previous state file.
candidates={filename,[filename '.bak']}; details='';
for k=1:numel(candidates)
    try
        data=load('-mat',candidates{k},name);
        assert(isfield(data,name),'workflow:State','Missing state variable.');
        value=data.(name); source=candidates{k}; return;
    catch err
        details=err.message;
    end
end
error('workflow:State','无法读取进度文件及备份：%s (%s)',filename,details);
end
