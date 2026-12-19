#!/usr/bin/perl
# Produce from a sealed tree, never from a live operator installation.
use strict;
use warnings FATAL => 'all';
use File::Find;
use Digest::SHA;

my ($commit, $root) = @ARGV;
die "usage: manifest.pl commit root\n" unless @ARGV == 2 && $commit =~ /\A[0-9a-f]{40}\z/;
die "invalid root\n" if -l $root || !-d $root;
chdir $root or die "cannot enter tree\n";
die "missing runtime\n" unless -f 'node' && -d 'release';
my %entries;
find({no_chdir => 1, wanted => sub {
    my $path = $File::Find::name;
    return if $path eq '.';
    die "invalid path\n" if $path =~ /[\x00-\x1f\x7f]/;
    my @info = lstat($path);
    die "unsafe entry\n" if !@info || -l _;
    my $mode = sprintf "%04o", $info[2] & 07777;
    if (-d _) {
        $entries{$path} = "$mode directory";
        return;
    }
    die "unsafe file\n" unless -f _ && $info[3] == 1;
    open my $file, '<:raw', $path or die "unreadable entry\n";
    $entries{$path} = "$mode " . Digest::SHA->new(256)->addfile($file)->hexdigest;
    close $file or die "close failed\n";
}}, '.');
print "commit $commit\n";
print "$entries{$_}  $_\n" for sort keys %entries;
