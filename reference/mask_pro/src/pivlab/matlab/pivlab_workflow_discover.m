function [jobs,notes]=pivlab_workflow_discover(parent,base)
% Discover experiment folders up to two levels below a selected parent.
assert(isfolder(parent),'workflow:BatchRoot','Condition parent directory does not exist.');
jobs={}; notes={}; visit(parent,0);
    function visit(folder,depth)
        primary=fullfile(folder,'00_raw');
        if isfolder(primary)
            append(primary); return;
        end
        children=dir(folder); children=children([children.isdir]);
        names={children.name}; names=names(~ismember(names,{'.','..'}));
        alternatives=names(startsWith(lower(string(names)),'00_raw_'));
        if numel(alternatives)==1
            append(fullfile(folder,alternatives{1})); return;
        elseif numel(alternatives)>1
            notes{end+1}=sprintf('%s: multiple image folders; add manually.',folder); return; %#ok<AGROW>
        end
        if depth>=2, return; end
        for child=1:numel(names)
            name=names{child};
            if startsWith(name,'.') || ~isempty(regexpi(name,'pivlab|^config$|^tools$|^session$|^workflow_logs$','once'))
                continue;
            end
            visit(fullfile(folder,name),depth+1);
        end
    end
    function append(folder)
        current=base; current.imageDir=folder; current.selectedImages={};
        current.outputRoot=pivlab_workflow_output(folder);
        try
            pivlab_workflow_images(current);
            jobs{end+1}=current;
        catch err
            notes{end+1}=sprintf('%s: %s',folder,err.message);
        end
    end
end
