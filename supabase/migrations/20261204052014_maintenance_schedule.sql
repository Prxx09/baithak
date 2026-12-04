-- Managed Supabase supports pg_cron; self-hosted operators must enable it first.
begin;
create extension if not exists pg_cron;
select cron.schedule('baithak-maintenance','*/5 * * * *',$job$
  select baithak_private.maintenance();
  delete from cron.job_run_details
  where jobid=(select jobid from cron.job where jobname='baithak-maintenance')
    and end_time < now()-interval '7 days';
$job$);
commit;
