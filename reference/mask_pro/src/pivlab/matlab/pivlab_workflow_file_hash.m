function value=pivlab_workflow_file_hash(filename)
% Stream large result files instead of loading them into memory for hashing.
fid=fopen(filename,'rb');
assert(fid~=-1,'workflow:ExportFile','无法读取导出文件：%s',filename);
closer=onCleanup(@()fclose(fid)); %#ok<NASGU>
digest=java.security.MessageDigest.getInstance('SHA-256');
while true
    bytes=fread(fid,1024*1024,'*uint8');
    if isempty(bytes), break; end
    digest.update(bytes);
end
value=lower(reshape(dec2hex(typecast(digest.digest(),'uint8'),2)',1,[]));
end
