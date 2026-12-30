package local.friday.tvagent;

import android.app.job.JobParameters;
import android.app.job.JobService;

public final class TvAgentKeepAliveJobService extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        final int jobId = params != null ? params.getJobId() : -1;
        TvAgentSelfHealer.ensureAllReady(getApplicationContext());
        TvAgentAdbKeeper.ensureAdbEnabled(getApplicationContext(), "job-" + jobId);
        TvAgentAdbKeeper.scheduleChainJob(getApplicationContext());
        return false;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}
