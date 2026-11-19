function pivlab_workflow_atomic_save(filename,name,value)
% Replace a small state file only after its replacement is fully written.
folder=fileparts(filename); if ~isfolder(folder), mkdir(folder); end
temporary=[tempname(folder) '.mat'];
payload=struct; payload.(name)=value;
save(temporary,'-struct','payload','-v7');
% Do not replace a good backup with an already corrupt primary.
if isfile(filename)
    valid=false;
    try
        previous=load('-mat',filename,name); valid=isfield(previous,name);
    catch
    end
    if valid
        backupTemp=[tempname(folder) '.mat'];
        copyfile(filename,backupTemp);
        movefile(backupTemp,[filename '.bak'],'f');
    end
end
movefile(temporary,filename,'f');
end
